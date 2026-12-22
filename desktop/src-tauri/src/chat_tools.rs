//! Read-only lecture tools for the AI chat. A cloud model calls these to look things up itself
//! instead of being handed one fixed set of passages.
//!
//! The lectures in scope are fixed when the question is asked. The caller (`chat.rs`)
//! leaves out lectures that may not be sent to the cloud, so no tool can list, search or read them.
//! Every excerpt carries a `[C<n>]` ref; refs map back to the recording as citations.

use crate::chat::{plan_query, rank_hits, seg_text, ChatCitation};
use crate::commands::lock;
use crate::models::{SearchHit, SessionMetadata, TranscriptRevision};
use crate::storage::LocalStore;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

const LIST_PAGE: usize = 50;
const SEARCH_RESULTS: usize = 12;
const SEARCH_LIMIT_PER_TERM: usize = 1000;
const READ_CHARS: usize = 12_000;
/// Utterances are joined into blocks of about this size, each with its own ref.
const BLOCK_CHARS: usize = 400;
const SUMMARY_CHARS: usize = 8_000;

/// Tool definitions as sent to the model.
pub(crate) fn definitions() -> Value {
    json!([
        {
            "name": "list_lectures",
            "description": "録音した講義の一覧を新しい順に返す。講義番号（L1 など）、日付、科目、題名、長さ、文字起こしと要約の有無が分かる。",
            "parameters": {
                "type": "object",
                "properties": {
                    "title_contains": {"type": "string", "description": "題名か科目名にこの文字列を含む講義だけに絞る（省略可）"},
                    "offset": {"type": "integer", "description": "続きを読むときの開始位置。既定は 0"}
                }
            }
        },
        {
            "name": "search_lectures",
            "description": "講義の文字起こしを全文検索し、該当する発言を前後の発言つきで返す。意味の検索ではなく文字列の一致なので、発言に出てきそうな短い単語を選ぶ。",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "検索語。空白で区切ると、いずれかに一致した発言を一致数の多い順に返す"},
                    "lecture_id": {"type": "string", "description": "この講義（L1 など）の中だけを検索する（省略可）"}
                },
                "required": ["query"]
            }
        },
        {
            "name": "read_transcript",
            "description": "1 つの講義の文字起こしを順に読む。長い講義は途中で区切られるので、続きは返された cursor を渡して読む。",
            "parameters": {
                "type": "object",
                "properties": {
                    "lecture_id": {"type": "string", "description": "講義番号（L1 など）"},
                    "start_seconds": {"type": "integer", "description": "この秒数の時点から読む（省略すると最初から）"},
                    "cursor": {"type": "integer", "description": "前回の結果にある続きの位置。start_seconds より優先する"}
                },
                "required": ["lecture_id"]
            }
        },
        {
            "name": "read_summary",
            "description": "1 つの講義について作成済みの要約を読む。講義全体の内容をつかむときに使う。",
            "parameters": {
                "type": "object",
                "properties": {"lecture_id": {"type": "string", "description": "講義番号（L1 など）"}},
                "required": ["lecture_id"]
            }
        }
    ])
}

fn timestamp(ms: i64) -> String {
    let s = ms.max(0) / 1000;
    format!("{}:{:02}:{:02}", s / 3600, s % 3600 / 60, s % 60)
}

fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => format!("{}…（以下省略）", &text[..end]),
        None => text.to_string(),
    }
}

/// Integers may arrive as `3`, `3.0` or `"3"`.
fn int_arg(args: &Value, key: &str) -> Option<i64> {
    let v = args.get(key)?;
    v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)).or_else(|| v.as_str()?.trim().parse().ok())
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

pub(crate) struct LectureTools<'a> {
    store: &'a Mutex<LocalStore>,
    /// Newest first; `L1` is the first entry.
    lectures: Vec<SessionMetadata>,
    courses: HashMap<String, String>,
    /// `C1` is the first entry.
    citations: Vec<ChatCitation>,
}

impl<'a> LectureTools<'a> {
    /// `lectures` must already be limited to what may be sent to the model.
    pub(crate) fn new(store: &'a Mutex<LocalStore>, lectures: Vec<SessionMetadata>) -> Result<Self, String> {
        let courses = lock(store)
            .list_courses()
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|c| (c.course_id, c.name))
            .collect();
        Ok(Self { store, lectures, courses, citations: vec![] })
    }

    pub(crate) fn citation(&self, reference: &str) -> Option<ChatCitation> {
        let n: usize = reference.strip_prefix('C')?.parse().ok()?;
        self.citations.get(n.checked_sub(1)?).cloned()
    }

    /// Run one tool. Problems are reported to the model as text so it can correct itself.
    pub(crate) fn run(&mut self, name: &str, args: &Value) -> Value {
        let first_ref = self.citations.len() + 1;
        let result = match name {
            "list_lectures" => self.list(args),
            "search_lectures" => self.search(args),
            "read_transcript" => self.read_transcript(args),
            "read_summary" => self.read_summary(args),
            _ => Err(format!("{name} というツールはありません。")),
        };
        let refs: Vec<String> = (first_ref..=self.citations.len()).map(|n| format!("C{n}")).collect();
        json!({ "content": result.unwrap_or_else(|e| e), "refs": refs })
    }

    /// What a call is about, for the progress display (search words or the lecture title).
    pub(crate) fn describe(&self, args: &Value) -> Option<String> {
        str_arg(args, "query")
            .or_else(|| str_arg(args, "title_contains"))
            .map(|s| s.chars().take(60).collect())
            .or_else(|| self.lecture(args).ok().map(|(_, l)| l.title.clone()))
    }

    fn lecture(&self, args: &Value) -> Result<(usize, &SessionMetadata), String> {
        let id = str_arg(args, "lecture_id").ok_or("lecture_id を指定してください。")?;
        id.trim_start_matches(['L', 'l'])
            .parse::<usize>()
            .ok()
            .and_then(|n| n.checked_sub(1))
            .and_then(|i| self.lectures.get(i).map(|l| (i, l)))
            .ok_or_else(|| format!("講義 {id} はありません。list_lectures で講義番号を確かめてください。"))
    }

    fn cite(&mut self, lecture: usize, segment_id: Option<String>, start_ms: i64) -> usize {
        let l = &self.lectures[lecture];
        self.citations.push(ChatCitation {
            session_id: l.session_id.clone(),
            title: l.title.clone(),
            segment_id,
            start_ms,
        });
        self.citations.len()
    }

    fn list(&self, args: &Value) -> Result<String, String> {
        let filter = str_arg(args, "title_contains").map(str::to_lowercase);
        let offset = int_arg(args, "offset").unwrap_or(0).max(0) as usize;
        let course = |l: &SessionMetadata| {
            l.course_id.as_ref().and_then(|c| self.courses.get(c)).map_or("科目なし", String::as_str)
        };
        let matching: Vec<(usize, &SessionMetadata)> = self
            .lectures
            .iter()
            .enumerate()
            .filter(|(_, l)| {
                filter.as_ref().is_none_or(|f| {
                    l.title.to_lowercase().contains(f) || course(l).to_lowercase().contains(f)
                })
            })
            .collect();
        if matching.is_empty() {
            return Ok("該当する講義はありません。".into());
        }
        let store = lock(self.store);
        let mut out = format!("全 {} 件\n", matching.len());
        for (i, l) in matching.iter().skip(offset).take(LIST_PAGE) {
            let date = chrono::DateTime::parse_from_rfc3339(&l.started_at)
                .map(|d| d.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_else(|_| l.started_at.clone());
            let has_summary = store.list_summaries(&l.session_id).is_ok_and(|s| !s.is_empty());
            out.push_str(&format!(
                "L{} | {date} | {} | {} | {} 分 | 文字起こし{} | 要約{}\n",
                i + 1,
                course(l),
                l.title,
                l.duration_ms / 60_000,
                if l.current_revision_id.is_some() { "あり" } else { "なし" },
                if has_summary { "あり" } else { "なし" },
            ));
        }
        let next = offset + LIST_PAGE;
        if next < matching.len() {
            out.push_str(&format!("続きは offset={next}\n"));
        }
        Ok(out)
    }

    fn search(&mut self, args: &Value) -> Result<String, String> {
        let query = str_arg(args, "query").ok_or("query を指定してください。")?;
        let only = match str_arg(args, "lecture_id") {
            Some(_) => Some(self.lecture(args)?.0),
            None => None,
        };
        // The model's own words count most; parts of long compounds widen the search.
        let mut terms: Vec<(String, f64)> = Vec::new();
        for (term, weight) in query.split_whitespace().take(12).map(|t| (t.to_string(), 3.0)).chain(plan_query(query).terms) {
            if !terms.iter().any(|(t, _)| t.eq_ignore_ascii_case(&term)) {
                terms.push((term, weight));
            }
        }
        let index: HashMap<&str, usize> = self
            .lectures
            .iter()
            .enumerate()
            .filter(|(i, _)| only.is_none_or(|o| o == *i))
            .map(|(i, l)| (l.session_id.as_str(), i))
            .collect();

        let mut found: Vec<(usize, SearchHit, String)> = Vec::new();
        {
            let store = lock(self.store);
            let ranked = rank_hits(&store, &terms, SEARCH_LIMIT_PER_TERM, |sid| index.contains_key(sid))?;
            let mut revisions: HashMap<String, Option<TranscriptRevision>> = HashMap::new();
            let mut shown: HashSet<String> = HashSet::new();
            for hit in ranked {
                if found.len() >= SEARCH_RESULTS {
                    break;
                }
                // Already part of the context of a better hit.
                if shown.contains(&hit.segment_id) {
                    continue;
                }
                let rev = revisions
                    .entry(hit.revision_id.clone())
                    .or_insert_with(|| store.get_transcript_revision(&hit.revision_id).ok());
                let text = match rev.as_ref().and_then(|r| Some((r, r.segments.iter().position(|s| s.segment_id == hit.segment_id)?))) {
                    Some((r, i)) => {
                        let range = i.saturating_sub(1)..=(i + 1).min(r.segments.len() - 1);
                        shown.extend(range.clone().map(|j| r.segments[j].segment_id.clone()));
                        range.map(|j| seg_text(r, j)).filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" ")
                    }
                    None => hit.excerpt.clone(),
                };
                found.push((index[hit.session_id.as_str()], hit, clip(&text, 600)));
            }
        }
        if found.is_empty() {
            return Ok("一致する発言はありません。別の言い方や短い単語で検索し直してください。".into());
        }
        let mut out = String::new();
        for (lecture, hit, text) in found {
            let n = self.cite(lecture, Some(hit.segment_id), hit.start_ms);
            out.push_str(&format!(
                "[C{n}] L{}「{}」{}（{} 秒）: {text}\n",
                lecture + 1,
                self.lectures[lecture].title,
                timestamp(hit.start_ms),
                hit.start_ms / 1000,
            ));
        }
        Ok(out)
    }

    fn read_transcript(&mut self, args: &Value) -> Result<String, String> {
        let (lecture, meta) = self.lecture(args)?;
        let title = meta.title.clone();
        let Some(revision_id) = meta.current_revision_id.clone() else {
            return Ok(format!("「{title}」にはまだ文字起こしがありません。"));
        };
        let rev = lock(self.store).get_transcript_revision(&revision_id).map_err(|e| e.to_string())?;
        let start = match (int_arg(args, "cursor"), int_arg(args, "start_seconds")) {
            (Some(c), _) => c.max(0) as usize,
            (None, Some(s)) => {
                // Include the utterance being spoken at that moment.
                let ms = s.max(0).saturating_mul(1000);
                rev.segments.iter().position(|seg| seg.end_ms > ms).unwrap_or(rev.segments.len())
            }
            (None, None) => 0,
        };
        if start >= rev.segments.len() {
            return Ok(format!("「{title}」の文字起こしはここまでです。"));
        }

        let mut out = format!("L{}「{title}」の文字起こし\n", lecture + 1);
        let mut total = 0;
        let mut i = start;
        while i < rev.segments.len() && total < READ_CHARS {
            let first = i;
            let mut block = String::new();
            let mut chars = 0;
            while i < rev.segments.len() && chars < BLOCK_CHARS {
                let text = seg_text(&rev, i);
                if !text.is_empty() {
                    if !block.is_empty() {
                        block.push(' ');
                    }
                    block.push_str(text);
                    chars += text.chars().count();
                }
                i += 1;
            }
            if block.is_empty() {
                continue;
            }
            total += chars;
            let seg = &rev.segments[first];
            let n = self.cite(lecture, Some(seg.segment_id.clone()), seg.start_ms);
            out.push_str(&format!("[C{n}] {}: {block}\n", timestamp(seg.start_ms)));
        }
        out.push_str(&if i < rev.segments.len() {
            format!("（続きは cursor={i}、全体は {} まで）", timestamp(rev.segments.last().map_or(0, |s| s.end_ms)))
        } else {
            "（文字起こしはここまで）".into()
        });
        Ok(out)
    }

    fn read_summary(&mut self, args: &Value) -> Result<String, String> {
        let (lecture, meta) = self.lecture(args)?;
        let title = meta.title.clone();
        let summaries = lock(self.store).list_summaries(&meta.session_id).map_err(|e| e.to_string())?;
        if summaries.is_empty() {
            return Ok(format!("「{title}」の要約はまだありません。read_transcript で文字起こしを読んでください。"));
        }
        let mut out = format!("L{}「{title}」の要約（AI が作成したもの）\n", lecture + 1);
        // Newest first: keep the latest of each kind.
        let mut kinds: HashSet<String> = HashSet::new();
        for s in summaries {
            if kinds.insert(s.template_id.clone()) {
                let n = self.cite(lecture, None, 0);
                out.push_str(&format!("[C{n}] {}\n{}\n\n", s.template_id, clip(&s.markdown, SUMMARY_CHARS)));
            }
        }
        Ok(out)
    }
}
