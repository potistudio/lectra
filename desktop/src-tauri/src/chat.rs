//! AI chat over recorded lectures.
//!
//! - `cloud`: the model looks things up itself with the read-only tools in `chat_tools`. All
//!   lectures in scope are visible to those tools when `cloud` is the summary engine chosen in
//!   settings, otherwise only those whose policy allows cloud AI (Default Deny). A model that cannot
//!   call tools gets the retrieved passages described below instead.
//! - `local`: the built-in model from settings (loopback only) always gets retrieved passages;
//!   small models are not reliable at calling tools.
//!
//! Retrieval: a natural-language question ("試験範囲や重要ポイントを教えて") is never sent to full-text search
//! as one string: it is split into content terms (kanji / katakana / latin runs; hiragana particles
//! and question words dropped), widened by intent (coursework, key points, review of the last
//! lecture), and every term is searched separately. Hits are ranked by how many terms they match,
//! given one utterance of context, and passed as numbered passages to the LLM. Without any
//! passages the model is still asked, and told that no lecture matched.
//!
//! When no LLM can answer, the relevant passages are returned as an honest fallback
//! (`fallback: true` + reason) instead of pretending to be a model answer.

use crate::commands::{blocking, lock, AppState};
use crate::chat_tools::LectureTools;
use crate::models::{SearchHit, SessionMetadata, SessionPolicy, TranscriptRevision};
use crate::storage::LocalStore;
use crate::worker_bridge::{AnswerPassage, SummaryTarget, TokenUsage};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::cell::RefCell;
use std::collections::HashMap;
use tauri::{AppHandle, Emitter};

const MAX_PASSAGES: usize = 14;
const MAX_PASSAGE_CHARS: usize = 600;
const SEARCH_LIMIT_PER_TERM: usize = 120;
const RECENT_SESSIONS: usize = 3;
const SUMMARY_PASSAGE_CHARS: usize = 1800;

/// Question words, verbs of asking and generic nouns that match almost every lecture.
const STOP_TERMS: &[&str] = &[
    "教", "何", "方", "事", "時", "今", "私", "僕", "俺", "内容", "箇所", "部分", "講義", "授業", "話", "場所",
    "所", "点", "回", "中", "後", "前", "今回", "全体", "感", "知", "思", "言", "聞", "見", "分", "説明", "質問",
    "the", "a", "an", "is", "are", "what", "which", "where", "when", "how", "about", "tell", "me", "please",
    "of", "in", "on", "to", "and", "or", "lecture", "class",
];
const ASSIGNMENT_TRIGGERS: &[&str] = &[
    "課題", "宿題", "レポート", "提出", "締切", "締め切り", "期限", "試験", "テスト", "範囲", "評価", "成績",
    "exam", "assignment", "homework", "deadline", "test", "quiz", "report",
];
const ASSIGNMENT_EXPANSION: &[&str] = &["課題", "提出", "締切", "期限", "試験", "テスト", "レポート", "範囲", "評価", "までに"];
const KEYPOINT_TRIGGERS: &[&str] = &["重要", "大事", "ポイント", "要点", "大切", "key", "important"];
const KEYPOINT_EXPANSION: &[&str] = &["重要", "大事", "ポイント", "覚えて", "必ず", "大切", "出ます", "出る"];
const RECENT_TRIGGERS: &[&str] = &["前回", "復習", "おさらい", "最近", "先週", "last", "recent", "review"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Script {
    Kanji,
    Katakana,
    Latin,
    Other,
}

fn script(c: char) -> Script {
    match c {
        '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}' | '々' | '〆' => Script::Kanji,
        '\u{30A0}'..='\u{30FF}' | '\u{31F0}'..='\u{31FF}' | 'ｦ'..='ﾟ' => Script::Katakana,
        c if c.is_ascii_alphanumeric() => Script::Latin,
        _ => Script::Other,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct QueryPlan {
    /// (term, weight). Words of the question weigh 2, intent expansions 1.
    pub terms: Vec<(String, f64)>,
    pub wants_recent: bool,
}

/// Turn a natural-language question into search terms.
pub fn plan_query(question: &str) -> QueryPlan {
    let lower = question.to_lowercase();
    let mut runs: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut cur_script = Script::Other;
    for c in lower.chars() {
        let sc = script(c);
        if sc != cur_script && !cur.is_empty() {
            runs.push(std::mem::take(&mut cur));
        }
        cur_script = sc;
        if sc != Script::Other {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        runs.push(cur);
    }

    let mut terms: Vec<(String, f64)> = Vec::new();
    let add = |t: &str, w: f64, terms: &mut Vec<(String, f64)>| {
        let t = t.trim();
        if t.chars().count() < 2 || STOP_TERMS.contains(&t) {
            return;
        }
        match terms.iter_mut().find(|(x, _)| x == t) {
            Some(entry) => entry.1 = entry.1.max(w),
            None => terms.push((t.to_string(), w)),
        }
    };
    for run in &runs {
        add(run, 2.0, &mut terms);
        // Long kanji compounds ("試験範囲") rarely occur verbatim: also search their 2-char parts.
        let chars: Vec<char> = run.chars().collect();
        if chars.len() >= 3 && chars.iter().all(|c| script(*c) == Script::Kanji) {
            for w in chars.windows(2) {
                add(&w.iter().collect::<String>(), 1.5, &mut terms);
            }
        }
    }
    let mentions = |list: &[&str]| list.iter().any(|k| lower.contains(k));
    if mentions(ASSIGNMENT_TRIGGERS) {
        for k in ASSIGNMENT_EXPANSION {
            add(k, 1.0, &mut terms);
        }
    }
    if mentions(KEYPOINT_TRIGGERS) {
        for k in KEYPOINT_EXPANSION {
            add(k, 1.0, &mut terms);
        }
    }
    QueryPlan { terms, wants_recent: mentions(RECENT_TRIGGERS) }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatCitation {
    pub session_id: String,
    pub title: String,
    pub segment_id: Option<String>,
    pub start_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatNote {
    #[serde(rename = "type")]
    pub note_type: String,
    pub text: String,
}

/// How long an answer took and the tokens it used (absent when the provider reported none).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatStats {
    pub elapsed_ms: u64,
    #[serde(default)]
    pub usage: Option<TokenUsage>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StoredChatMessage {
    pub id: String,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default)]
    pub citations: Vec<ChatCitation>,
    #[serde(default)]
    pub note: Option<ChatNote>,
    #[serde(default)]
    pub model_label: Option<String>,
    #[serde(default)]
    pub stats: Option<ChatStats>,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatSessionSummary {
    pub chat_id: String,
    pub title: String,
    pub course_id: Option<String>,
    pub provider: String,
    pub message_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatSessionDetail {
    pub session: ChatSessionSummary,
    pub messages: Vec<StoredChatMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatAnswer {
    pub answer: String,
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default)]
    pub usage: Option<TokenUsage>,
    pub citations: Vec<ChatCitation>,
    pub provider: String,
    pub model_id: Option<String>,
    /// True when no LLM answered: `answer` lists the relevant passages verbatim.
    pub fallback: bool,
    pub fallback_reason: Option<String>,
    /// Transcribed lectures withheld because they do not allow cloud AI.
    pub withheld_sessions: usize,
}

#[derive(Debug, Clone)]
struct Passage {
    session_id: String,
    title: String,
    segment_id: Option<String>,
    start_ms: i64,
    text: String,
}

fn fmt_ts(ms: i64) -> String {
    let s = ms.max(0) / 1000;
    let (h, m, sec) = (s / 3600, s % 3600 / 60, s % 60);
    if h > 0 { format!("{h}:{m:02}:{sec:02}") } else { format!("{m:02}:{sec:02}") }
}

fn clip(text: &str, max: usize) -> String {
    let t: String = text.chars().take(max).collect();
    if text.chars().count() > max { format!("{t}…") } else { t }
}

pub(crate) fn seg_text(rev: &TranscriptRevision, i: usize) -> &str {
    let s = &rev.segments[i];
    s.edited.as_deref().unwrap_or(&s.verbatim).trim()
}

/// Search every term and rank the hits by how many terms they match, then by weight.
pub(crate) fn rank_hits(
    store: &LocalStore,
    terms: &[(String, f64)],
    limit_per_term: usize,
    in_scope: impl Fn(&str) -> bool,
) -> Result<Vec<SearchHit>, String> {
    // segment_id -> (score, matched terms, hit)
    let mut scored: HashMap<String, (f64, usize, SearchHit)> = HashMap::new();
    for (term, weight) in terms {
        for hit in store.search_fulltext(term, limit_per_term).map_err(|e| e.to_string())? {
            if !in_scope(&hit.session_id) {
                continue;
            }
            let entry = scored.entry(hit.segment_id.clone()).or_insert_with(|| (0.0, 0, hit.clone()));
            entry.0 += weight * (1.0 + hit.score);
            entry.1 += 1;
        }
    }
    let mut ranked: Vec<_> = scored.into_values().collect();
    ranked.sort_by(|a, b| (b.1, b.0).partial_cmp(&(a.1, a.0)).unwrap_or(std::cmp::Ordering::Equal));
    Ok(ranked.into_iter().map(|(_, _, hit)| hit).collect())
}

/// Why the tool-calling answer did not happen.
enum ToolAnswerError {
    /// The model cannot call tools: ask it again with retrieved passages.
    Unsupported,
    Failed(String),
}

impl AppState {
    /// Relevant passages for a question within the sessions in scope.
    #[cfg(test)]
    fn retrieve_passages(&self, question: &str, course_id: Option<&str>) -> Result<Vec<Passage>, String> {
        let sessions = self.sessions_in_scope(course_id)?;
        self.retrieve_with_history(question, &sessions, &[])
    }

    /// Lectures of the course (or all of them), newest first.
    fn sessions_in_scope(&self, course_id: Option<&str>) -> Result<Vec<SessionMetadata>, String> {
        let mut sessions = lock(&self.store).list_sessions().map_err(|e| e.to_string())?;
        sessions.retain(|s| course_id.is_none_or(|c| s.course_id.as_deref() == Some(c)));
        Ok(sessions)
    }

    fn retrieve_with_history(
        &self,
        question: &str,
        sessions: &[SessionMetadata],
        history: &[serde_json::Value],
    ) -> Result<Vec<Passage>, String> {
        let plan = history_plan(question, history);
        let store = lock(&self.store);
        let by_id: HashMap<&str, &SessionMetadata> = sessions.iter().map(|s| (s.session_id.as_str(), s)).collect();

        let ranked = rank_hits(&store, &plan.terms, SEARCH_LIMIT_PER_TERM, |sid| by_id.contains_key(sid))?;

        let mut revisions: HashMap<String, Option<TranscriptRevision>> = HashMap::new();
        let mut passages: Vec<Passage> = Vec::new();
        for hit in ranked.into_iter().take(MAX_PASSAGES) {
            let Some(meta) = by_id.get(hit.session_id.as_str()) else { continue };
            let rev = revisions
                .entry(hit.revision_id.clone())
                .or_insert_with(|| store.get_transcript_revision(&hit.revision_id).ok());
            // One utterance before and after: a hit alone is often half a sentence.
            let text = match rev.as_ref().and_then(|r| r.segments.iter().position(|s| s.segment_id == hit.segment_id).map(|i| (r, i))) {
                Some((r, i)) => {
                    let lo = i.saturating_sub(1);
                    let hi = (i + 1).min(r.segments.len() - 1);
                    (lo..=hi).map(|j| seg_text(r, j)).filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" ")
                }
                None => hit.excerpt.clone(),
            };
            passages.push(Passage {
                session_id: hit.session_id.clone(),
                title: meta.title.clone(),
                segment_id: Some(hit.segment_id.clone()),
                start_ms: hit.start_ms,
                text: clip(&text, MAX_PASSAGE_CHARS),
            });
        }

        // Nothing matched (or the question is about recent lectures): use the latest lectures'
        // summaries (or their opening) so a general question still gets a grounded answer.
        if passages.is_empty() || plan.wants_recent {
            let mut recent: Vec<&SessionMetadata> = sessions.iter().filter(|s| s.current_revision_id.is_some()).collect();
            recent.sort_by(|a, b| b.started_at.cmp(&a.started_at));
            for meta in recent.into_iter().take(RECENT_SESSIONS) {
                let summary = store
                    .list_summaries(&meta.session_id)
                    .ok()
                    .and_then(|v| v.into_iter().next());
                let (text, segment_id, start_ms) = match summary {
                    Some(s) => (clip(&s.markdown, SUMMARY_PASSAGE_CHARS), None, 0),
                    None => {
                        let Some(rev) = meta.current_revision_id.as_deref().and_then(|r| store.get_transcript_revision(r).ok())
                        else {
                            continue;
                        };
                        let opening: String =
                            (0..rev.segments.len()).map(|i| seg_text(&rev, i)).collect::<Vec<_>>().join(" ");
                        (clip(&opening, SUMMARY_PASSAGE_CHARS), rev.segments.first().map(|s| s.segment_id.clone()), 0)
                    }
                };
                if text.trim().is_empty() {
                    continue;
                }
                passages.push(Passage {
                    session_id: meta.session_id.clone(),
                    title: meta.title.clone(),
                    segment_id,
                    start_ms,
                    text,
                });
            }
        }
        Ok(passages)
    }

    /// Let a cloud model answer by looking things up in `sessions`, which must only hold lectures
    /// that may be sent to it.
    #[allow(clippy::too_many_arguments)]
    fn answer_with_lecture_tools(
        &self,
        question: &str,
        sessions: &[SessionMetadata],
        target: &SummaryTarget,
        history: &[serde_json::Value],
        progress: &dyn Fn(&serde_json::Value),
        cancel: Option<&crate::commands::CancelGuard>,
        withheld: usize,
    ) -> Result<ChatAnswer, ToolAnswerError> {
        let mut tools = LectureTools::new(&self.store, sessions.to_vec()).map_err(ToolAnswerError::Failed)?;
        // Every progress event carries all steps and the tokens so far, so nothing is lost when the
        // UI skips events.
        let steps: RefCell<Vec<serde_json::Value>> = RefCell::new(vec![]);
        let usage = RefCell::new(serde_json::Value::Null);
        let emit = |data: &serde_json::Value| {
            let mut data = data.clone();
            data["tool_steps"] = json!(*steps.borrow());
            if data["usage"].is_object() {
                *usage.borrow_mut() = data["usage"].clone();
            } else {
                data["usage"] = usage.borrow().clone();
            }
            progress(&data);
        };
        let base = json!({"provider": target.provider, "model_id": target.model_id, "is_cloud": true});
        let stage = |name: &str| {
            let mut data = base.clone();
            data["stage"] = json!(name);
            data
        };
        emit(&stage("starting"));
        let policy = SessionPolicy { cloud_ai_allowed: true, ..Default::default() };
        let out = lock(&self.worker)
            .answer_with_tools(
                question,
                &crate::chat_tools::definitions(),
                None,
                &policy,
                target,
                history,
                cancel.map(|c| c.0.as_ref()),
                &mut |d| emit(d),
                &mut |name, args| {
                    steps.borrow_mut().push(json!({"tool": name, "detail": tools.describe(args)}));
                    emit(&stage("tool"));
                    tools.run(name, args)
                },
            )
            .map_err(|e| {
                if e.is_tools_unsupported() {
                    ToolAnswerError::Unsupported
                } else {
                    ToolAnswerError::Failed(e.to_string())
                }
            })?;
        let mut citations: Vec<ChatCitation> = Vec::new();
        for c in out.cited.iter().filter_map(|r| tools.citation(r)) {
            // The same place can be read by several calls.
            if !citations.contains(&c) {
                citations.push(c);
            }
        }
        let looked_up = !steps.borrow().is_empty();
        Ok(ChatAnswer {
            answer: out.answer,
            thinking: out.thinking,
            usage: out.usage,
            citations,
            provider: out.provider,
            model_id: target.model_id.clone().or(Some(out.model_id)),
            fallback: false,
            fallback_reason: None,
            // Irrelevant when the question needed no lecture at all.
            withheld_sessions: if looked_up { withheld } else { 0 },
        })
    }

    /// Answer a question about the recorded lectures (see module docs for the policy rules).
    pub fn ask_lectures(
        &self,
        question: &str,
        course_id: Option<&str>,
        provider: &str,
        progress: &dyn Fn(&serde_json::Value),
    ) -> Result<ChatAnswer, String> {
        self.ask_with_history(question, course_id, provider, progress, &[], "ja", None)
    }
    fn ask_with_history(
        &self,
        question: &str,
        course_id: Option<&str>,
        provider: &str,
        progress: &dyn Fn(&serde_json::Value),
        history: &[serde_json::Value],
        locale: &str,
        cancel: Option<&crate::commands::CancelGuard>,
    ) -> Result<ChatAnswer, String> {
        let question = question.trim();
        if question.is_empty() || question.chars().count() > 2000 {
            return Err(crate::messages::question_length(&locale).into());
        }
        let is_cloud = provider == "cloud";
        let settings = self.get_app_settings()?;
        let mut sessions = self.sessions_in_scope(course_id)?;

        // Prior local replies can quote lectures that lack cloud consent.
        let history = if is_cloud && settings.summary_engine != "cloud" {
            &[][..]
        } else {
            history
        };
        let mut withheld = 0usize;
        // When the user has explicitly selected "cloud" in settings, allow using all sessions
        // rather than blocking on a per-session flag that has no UI toggle.
        if is_cloud && settings.summary_engine != "cloud" {
            sessions.retain(|s| {
                let allowed = crate::policy::assert_allowed(&s.policy, crate::policy::PolicyAction::CloudAi).is_ok();
                withheld += usize::from(!allowed && s.current_revision_id.is_some());
                allowed
            });
            if sessions.is_empty() && withheld > 0 {
                // Default Deny: nothing leaves the device, and nothing is substituted silently.
                return Ok(ChatAnswer {
                    answer: String::new(),
                    thinking: None,
                    usage: None,
                    citations: vec![],
                    provider: "none".into(),
                    model_id: None,
                    fallback: true,
                    fallback_reason: Some("cloud_not_allowed".into()),
                    withheld_sessions: withheld,
                });
            }
        }
        let mut target = if is_cloud { self.cloud_target(&settings) } else { Ok(self.builtin_target(&settings)) };

        if is_cloud {
            if let Ok(cloud) = &target {
                match self.answer_with_lecture_tools(question, &sessions, cloud, history, progress, cancel, withheld) {
                    Ok(answer) => return Ok(answer),
                    Err(ToolAnswerError::Unsupported) => {}
                    Err(ToolAnswerError::Failed(reason)) => target = Err(reason),
                }
                if let Some(c) = cancel {
                    c.check()?;
                }
            }
        }

        progress(&json!({"stage": "searching", "is_cloud": is_cloud}));
        let passages = self.retrieve_with_history(question, &sessions, history)?;

        let mut unique_sources: Vec<String> = Vec::new();
        for p in &passages {
            if !unique_sources.contains(&p.title) {
                unique_sources.push(p.title.clone());
            }
        }
        progress(&json!({
            "stage": "retrieved",
            "passage_count": passages.len(),
            "sources": unique_sources,
            "is_cloud": is_cloud,
        }));

        let refs: Vec<AnswerPassage> = passages
            .iter()
            .enumerate()
            .map(|(i, p)| AnswerPassage {
                reference: format!("C{}", i + 1),
                label: if p.segment_id.is_some() && p.start_ms > 0 {
                    format!("{} · {}", p.title, fmt_ts(p.start_ms))
                } else {
                    p.title.clone()
                },
                text: p.text.clone(),
            })
            .collect();
        let citation_of = |p: &Passage| ChatCitation {
            session_id: p.session_id.clone(),
            title: p.title.clone(),
            segment_id: p.segment_id.clone(),
            start_ms: p.start_ms,
        };

        let attempt = match target {
            Ok(target) => {
                progress(&json!({
                    "stage": "starting",
                    "provider": target.provider,
                    "model_id": target.model_id,
                    "is_cloud": target.is_cloud(),
                }));
                // Cloud: `sessions` was already limited to what may be sent (see above). Local: stays here.
                let policy = SessionPolicy { cloud_ai_allowed: is_cloud, ..Default::default() };
                self.prepare_target(target).and_then(|(target, _lease)| {
                    lock(&self.worker)
                        .answer(
                            question,
                            &refs,
                            &policy,
                            &target,
                            history,
                            cancel.map(|c| c.0.as_ref()),
                            &mut |d| progress(d),
                        )
                        .map(|out| (out, target))
                        .map_err(|e| e.to_string())
                })
            }
            Err(e) => Err(e),
        };

        if let Some(c) = cancel {
            c.check()?;
        }
        match attempt {
            Ok((out, target)) => {
                let cited: Vec<ChatCitation> = out
                    .cited
                    .iter()
                    .filter_map(|r| r.trim_start_matches('C').parse::<usize>().ok())
                    .filter_map(|n| passages.get(n.wrapping_sub(1)))
                    .map(citation_of)
                    .collect();
                Ok(ChatAnswer {
                    answer: out.answer,
                    thinking: out.thinking,
                    usage: out.usage,
                    citations: cited,
                    provider: out.provider,
                    model_id: target.model_id.clone().or(Some(out.model_id)),
                    fallback: false,
                    fallback_reason: None,
                    withheld_sessions: withheld,
                })
            }
            // Nothing to show instead of an answer: report why there is none.
            Err(reason) if passages.is_empty() => Err(crate::policy::redact_log_message(&reason)),
            Err(reason) => {
                // Honest fallback: the relevant passages themselves, clearly marked as such.
                let answer = passages
                    .iter()
                    .take(6)
                    .map(|p| format!("- **{}**: {}", p.title, clip(&p.text, 220)))
                    .collect::<Vec<_>>()
                    .join("\n");
                Ok(ChatAnswer {
                    answer,
                    thinking: None,
                    usage: None,
                    citations: passages.iter().take(6).map(citation_of).collect(),
                    provider: "local-search".into(),
                    model_id: None,
                    fallback: true,
                    fallback_reason: Some(crate::policy::redact_log_message(&reason)),
                    withheld_sessions: withheld,
                })
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn ask_lectures(
    app: AppHandle,
    request_id: String,
    question: String,
    course_id: Option<String>,
    provider: Option<String>,
    chat_id: Option<String>,
    locale: Option<String>,
) -> Result<ChatAnswer, String> {
    let handle = app.clone();
    blocking(app, move |s| {
        let guard = crate::commands::CancelGuard::start(&s.chat_cancels, &request_id)?;
        let mut history = vec![];
        if let Some(id) = chat_id {
            let detail = lock(&s.store).get_chat_session(&id).map_err(|e| e.to_string())?;
            history = prior_messages(detail.messages, &question);
        }
        let emit = |data: &serde_json::Value| {
            let _ = handle.emit("chat-progress", json!({ "request_id": request_id, "data": data }));
        };
        s.ask_with_history(
            &question,
            course_id.as_deref(),
            provider.as_deref().unwrap_or("local"),
            &emit,
            &history,
            locale.as_deref().unwrap_or("ja"),
            Some(&guard),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn list_chat_sessions(app: AppHandle) -> Result<Vec<ChatSessionSummary>, String> {
    blocking(app, |s| lock(&s.store).list_chat_sessions().map_err(|e| e.to_string())).await
}

#[tauri::command]
pub(crate) async fn get_chat_session(
    app: AppHandle,
    chat_id: String,
) -> Result<ChatSessionDetail, String> {
    blocking(app, move |s| {
        lock(&s.store)
            .get_chat_session(&chat_id)
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub(crate) async fn create_chat_session(
    app: AppHandle,
    title: Option<String>,
    course_id: Option<String>,
    provider: Option<String>,
    locale: Option<String>,
) -> Result<ChatSessionSummary, String> {
    let default_title = crate::messages::new_chat(locale.as_deref().unwrap_or("ja"));
    let title: Option<String> = title.filter(|t| !t.trim().is_empty());
    blocking(app, move |s| {
        lock(&s.store)
            .create_chat_session(
                title.as_deref().unwrap_or(default_title),
                course_id.as_deref(),
                provider.as_deref().unwrap_or("local"),
            )
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub(crate) async fn update_chat_session(
    app: AppHandle,
    chat_id: String,
    title: Option<String>,
    course_id: Option<String>,
    clear_course_id: Option<bool>,
    provider: Option<String>,
) -> Result<ChatSessionSummary, String> {
    blocking(app, move |s| {
        let course_patch = if clear_course_id == Some(true) {
            Some(None)
        } else {
            course_id.as_deref().map(Some)
        };
        lock(&s.store)
            .update_chat_session(&chat_id, title.as_deref(), course_patch, provider.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub(crate) async fn append_chat_message(
    app: AppHandle,
    chat_id: String,
    message: StoredChatMessage,
) -> Result<ChatSessionSummary, String> {
    blocking(app, move |s| {
        lock(&s.store)
            .append_chat_message(&chat_id, &message)
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub(crate) async fn delete_chat_session(app: AppHandle, chat_id: String) -> Result<bool, String> {
    blocking(app, move |s| {
        lock(&s.store)
            .delete_chat_session(&chat_id)
            .map_err(|e| e.to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn terms(q: &str) -> Vec<String> {
        plan_query(q).terms.into_iter().map(|(t, _)| t).collect()
    }

    #[test]
    fn natural_questions_become_content_terms() {
        let t = terms("試験範囲や重要ポイントを教えて");
        assert!(t.contains(&"試験範囲".to_string()));
        assert!(t.contains(&"試験".to_string()) && t.contains(&"範囲".to_string()));
        assert!(t.contains(&"ポイント".to_string()) && t.contains(&"重要".to_string()));
        // Intent expansion for coursework.
        assert!(t.contains(&"課題".to_string()) && t.contains(&"提出".to_string()));
        // Particles / question verbs are not terms.
        assert!(!t.iter().any(|x| x.contains('を') || x == "教"));
    }

    fn state_with_lecture(texts: &[&str], cloud_allowed: bool) -> (tempfile::TempDir, AppState, String) {
        use crate::models::*;
        let dir = tempfile::tempdir().unwrap();
        let store = crate::storage::LocalStore::open(dir.path()).unwrap();
        let session = store
            .create_session("第5回 植物生理学", SessionSource::Manual, None, vec![], RecordingState::Finalized)
            .unwrap();
        if cloud_allowed {
            store
                .update_session_policy(&session.session_id, SessionPolicy { cloud_ai_allowed: true, ..Default::default() })
                .unwrap();
        }
        let rev = TranscriptRevision {
            revision_id: uuid::Uuid::new_v4().to_string(),
            session_id: session.session_id.clone(),
            parent_revision_id: None,
            created_at: chrono::Utc::now().to_rfc3339(),
            origin: TranscriptOrigin::Asr,
            model_id: None,
            model_revision: None,
            runtime: None,
            transcript_mode: TranscriptMode::Verbatim,
            segments: texts
                .iter()
                .enumerate()
                .map(|(i, t)| Segment {
                    segment_id: uuid::Uuid::new_v4().to_string(),
                    start_ms: i as i64 * 60_000,
                    end_ms: i as i64 * 60_000 + 5_000,
                    speaker_id: None,
                    speaker_kind: "unknown".into(),
                    language: Some("ja".into()),
                    verbatim: (*t).into(),
                    clean: None,
                    edited: None,
                    words: vec![],
                })
                .collect(),
        };
        store.save_transcript_revision(&rev, true).unwrap();
        let worker = crate::worker_bridge::WorkerConfig {
            program: "lectra-worker-binary-that-does-not-exist".into(),
            args: vec![],
            cwd: None,
            env: vec![],
            request_timeout_ms: 1_000,
            max_restarts: 0,
        };
        (dir, AppState::new(store, worker), session.session_id)
    }

    #[test]
    fn natural_question_finds_relevant_utterances_with_context() {
        let (_d, state, sid) = state_with_lecture(
            &["光合成の仕組みを説明します", "期末試験の範囲は第1回から第5回までです", "持ち込みは不可です", "葉緑体の構造"],
            false,
        );
        // The whole sentence has no FTS hit; its terms do.
        assert!(lock(&state.store).search_fulltext("試験範囲や重要ポイントを教えて", 10).unwrap().is_empty());
        let passages = state.retrieve_passages("試験範囲や重要ポイントを教えて", None).unwrap();
        assert!(!passages.is_empty());
        assert_eq!(passages[0].session_id, sid);
        assert!(passages[0].text.contains("期末試験の範囲"));
        assert!(passages[0].text.contains("持ち込みは不可"), "neighbour utterance gives context");
        // Course scope filters sessions.
        assert!(state.retrieve_passages("試験範囲", Some("other-course")).unwrap().is_empty());
    }

    #[test]
    fn unmatched_question_falls_back_to_recent_lectures() {
        let (_d, state, sid) = state_with_lecture(&["光合成の仕組みを説明します"], false);
        let passages = state.retrieve_passages("量子力学について", None).unwrap();
        assert_eq!(passages.len(), 1);
        assert_eq!(passages[0].session_id, sid);
    }

    #[test]
    fn cloud_chat_sends_nothing_without_session_permission() {
        let (_d, state, _sid) = state_with_lecture(&["期末試験の範囲は第5回までです"], false);
        let out = state.ask_lectures("試験範囲は？", None, "cloud", &|_| {}).unwrap();
        assert!(out.fallback);
        assert_eq!(out.fallback_reason.as_deref(), Some("cloud_not_allowed"));
        assert_eq!(out.withheld_sessions, 1);
        assert!(out.answer.is_empty() && out.citations.is_empty());
    }

    #[test]
    fn cloud_chat_without_api_setup_falls_back_honestly_to_passages() {
        let (_d, state, sid) = state_with_lecture(&["期末試験の範囲は第5回までです"], true);
        let out = state.ask_lectures("試験範囲は？", None, "cloud", &|_| {}).unwrap();
        assert!(out.fallback, "no cloud provider configured: never pretend to be a model answer");
        assert_eq!(out.provider, "local-search");
        assert!(out.answer.contains("期末試験の範囲"));
        assert_eq!(out.citations[0].session_id, sid);
    }

    fn numbered_lines(n: usize) -> Vec<String> {
        (0..n).map(|i| format!("発言{i}番 {}", "あ".repeat(90))).collect()
    }

    #[test]
    fn lecture_tools_search_and_read_with_citable_refs() {
        let mut lines = numbered_lines(200);
        lines[150] = "期末試験の範囲は第1回から第5回までです".into();
        let texts: Vec<&str> = lines.iter().map(String::as_str).collect();
        let (_d, state, sid) = state_with_lecture(&texts, false);
        let mut tools = LectureTools::new(&state.store, state.sessions_in_scope(None).unwrap()).unwrap();

        let list = tools.run("list_lectures", &json!({}));
        let list = list["content"].as_str().unwrap();
        assert!(list.contains("L1 |") && list.contains("第5回 植物生理学") && list.contains("要約なし"), "{list}");

        let hit = tools.run("search_lectures", &json!({"query": "期末試験 範囲", "lecture_id": "L1"}));
        assert!(hit["content"].as_str().unwrap().contains("第5回まで"));
        let c = tools.citation(hit["refs"][0].as_str().unwrap()).unwrap();
        assert_eq!((c.session_id.as_str(), c.start_ms), (sid.as_str(), 150 * 60_000));

        // Following the cursor reads every utterance exactly once.
        let mut all = String::new();
        let mut args = json!({"lecture_id": "L1"});
        for _ in 0..10 {
            let page = tools.run("read_transcript", &args)["content"].as_str().unwrap().to_string();
            let next = page.split("cursor=").nth(1).map(|r| r.chars().take_while(char::is_ascii_digit).collect::<String>());
            all.push_str(&page);
            match next {
                Some(n) => args["cursor"] = json!(n),
                None => break,
            }
        }
        assert!(all.contains("文字起こしはここまで"));
        for i in (0..200).filter(|i| *i != 150) {
            assert_eq!(all.matches(&format!("発言{i}番")).count(), 1, "utterance {i}");
        }
        let at = tools.run("read_transcript", &json!({"lecture_id": "L1", "start_seconds": 150 * 60}));
        assert!(at["content"].as_str().unwrap().lines().nth(1).unwrap().contains("期末試験"));

        // Mistakes come back as text the model can act on.
        for (name, args) in [
            ("read_transcript", json!({"lecture_id": "L9"})),
            ("search_lectures", json!({})),
            ("delete_lecture", json!({})),
        ] {
            let out = tools.run(name, &args);
            assert!(!out["content"].as_str().unwrap().is_empty() && out["refs"].as_array().unwrap().is_empty());
        }
    }

    /// The model's tool calls reach the store, and lectures without cloud permission stay hidden.
    #[test]
    fn cloud_model_looks_things_up_only_in_permitted_lectures() {
        let python = if cfg!(windows) { "python" } else { "python3" };
        if std::process::Command::new(python).arg("--version").output().is_err() {
            return;
        }
        // Calls each tool, then answers with everything it was shown.
        let script = r###"
import json, sys
req = json.loads(sys.stdin.readline())
assert req["params"]["tools"] and "passages" not in req["params"]
seen = []
for name, args in [("list_lectures", {}), ("search_lectures", {"query": "試験"}), ("read_transcript", {"lecture_id": "L2"})]:
    print(json.dumps({"id": req["id"], "event": "tool_call", "data": {"name": name, "arguments": args}}), flush=True)
    seen.append(json.loads(sys.stdin.readline())["tool_result"]["content"])
print(json.dumps({"id": req["id"], "ok": True, "result": {"answer": "\n".join(seen), "cited": ["C1", "C99"], "provider": "openai", "model_id": "m"}}), flush=True)
sys.stdin.readline()
"###;
        let (_d, state, sid) = state_with_lecture(&["期末試験の範囲は第5回までです"], true);
        {
            use crate::models::*;
            let store = lock(&state.store);
            let secret = store
                .create_session("非公開ゼミ", SessionSource::Manual, None, vec![], RecordingState::Finalized)
                .unwrap();
            let mut rev = store
                .get_transcript_revision(store.get_session(&sid).unwrap().current_revision_id.as_deref().unwrap())
                .unwrap();
            rev.revision_id = uuid::Uuid::new_v4().to_string();
            rev.session_id = secret.session_id;
            rev.segments[0].segment_id = uuid::Uuid::new_v4().to_string();
            rev.segments[0].verbatim = "試験の秘密の話".into();
            store.save_transcript_revision(&rev, true).unwrap();
        }
        *lock(&state.worker) = crate::worker_bridge::WorkerBridge::new(crate::worker_bridge::WorkerConfig {
            program: python.into(),
            args: vec!["-c".into(), script.into()],
            cwd: None,
            env: vec![("PYTHONIOENCODING".into(), "utf-8".into())],
            request_timeout_ms: 10_000,
            max_restarts: 0,
        });
        let mut sessions = state.sessions_in_scope(None).unwrap();
        assert_eq!(sessions.len(), 2);
        sessions.retain(|s| s.policy.cloud_ai_allowed);
        let target = SummaryTarget {
            provider: "openai".into(),
            model_id: Some("m".into()),
            base_url: None,
            api_key: Some("k".into()),
            requests_per_minute: Some(6),
        };
        let events = RefCell::new(vec![]);
        let progress = |d: &serde_json::Value| events.borrow_mut().push(d.clone());
        let Ok(out) = state.answer_with_lecture_tools("試験は？", &sessions, &target, &[], &progress, None, 1) else {
            panic!("no answer");
        };
        assert!(out.answer.contains("第5回まで"));
        assert!(!out.answer.contains("秘密") && !out.answer.contains("非公開ゼミ"));
        assert!(out.answer.contains("講義 L2 はありません"));
        assert_eq!(out.citations.len(), 1);
        assert_eq!(out.citations[0].session_id, sid);
        assert_eq!(out.withheld_sessions, 1);
        let last = events.borrow().last().cloned().unwrap();
        assert_eq!(last["tool_steps"].as_array().unwrap().len(), 3);
        assert_eq!(last["tool_steps"][1], json!({"tool": "search_lectures", "detail": "試験"}));
    }

    #[test]
    fn question_without_any_lecture_reports_the_real_problem() {
        let (_d, state, _sid) = state_with_lecture(&["光合成"], false);
        // No lecture in this course: the model is still tried, and its failure is what is reported.
        let err = state.ask_lectures("あなたは何ができる？", Some("empty-course"), "local", &|_| {}).unwrap_err();
        assert!(!err.is_empty() && !err.contains("no_passages"));
    }

    #[test]
    fn recent_questions_and_english_are_handled() {
        assert!(plan_query("前回の復習内容は？").wants_recent);
        let t = terms("What is the deadline of the report?");
        assert!(t.contains(&"deadline".to_string()) && t.contains(&"report".to_string()));
        assert!(!t.contains(&"what".to_string()));
    }

    #[test]
    fn chat_sessions_persist_and_resume_with_messages_and_thinking() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::storage::LocalStore::open(dir.path()).unwrap();

        let created = store
            .create_chat_session("試験範囲について", None, "cloud")
            .unwrap();
        assert_eq!(created.message_count, 0);
        assert_eq!(created.provider, "cloud");

        let user_msg = StoredChatMessage {
            id: "m1".into(),
            role: "user".into(),
            content: "試験範囲は？".into(),
            thinking: None,
            citations: vec![],
            note: None,
            model_label: None,
            stats: None,
            created_at: String::new(),
        };
        store.append_chat_message(&created.chat_id, &user_msg).unwrap();

        let assistant_msg = StoredChatMessage {
            id: "m2".into(),
            role: "assistant".into(),
            content: "第1〜5回です。".into(),
            thinking: Some("第5回の発言を確認しました。".into()),
            citations: vec![ChatCitation {
                session_id: "s1".into(),
                title: "第5回".into(),
                segment_id: Some("seg1".into()),
                start_ms: 1000,
            }],
            note: None,
            model_label: Some("gemini · gemini-2.5-flash".into()),
            stats: Some(ChatStats {
                elapsed_ms: 4200,
                usage: Some(TokenUsage { input_tokens: 1234, output_tokens: 56 }),
            }),
            created_at: String::new(),
        };
        let updated = store
            .append_chat_message(&created.chat_id, &assistant_msg)
            .unwrap();
        assert_eq!(updated.message_count, 2);

        let list = store.list_chat_sessions().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].chat_id, created.chat_id);

        let resumed = store.get_chat_session(&created.chat_id).unwrap();
        assert_eq!(resumed.messages.len(), 2);
        assert_eq!(
            resumed.messages[1].thinking.as_deref(),
            Some("第5回の発言を確認しました。")
        );
        assert_eq!(resumed.messages[1].citations.len(), 1);
        assert_eq!(resumed.messages[1].stats, assistant_msg.stats);
        assert_eq!(resumed.messages[0].stats, None);

        assert!(store.delete_chat_session(&created.chat_id).unwrap());
        assert!(store.list_chat_sessions().unwrap().is_empty());
    }
}

fn prior_messages(mut messages: Vec<StoredChatMessage>, q: &str) -> Vec<serde_json::Value> {
    if messages
        .last()
        .is_some_and(|m| m.role == "user" && m.content.trim() == q.trim())
    {
        messages.pop();
    }
    trim_history(messages.into_iter().map(|m| (m.role, m.content)))
}

/// The last 8 turns, newest first up to 6,000 characters.
pub(crate) fn trim_history(
    turns: impl DoubleEndedIterator<Item = (String, String)>,
) -> Vec<serde_json::Value> {
    let mut remaining = 6000;
    let mut result = vec![];
    for (role, content) in turns
        .rev()
        .filter(|(role, _)| matches!(role.as_str(), "user" | "assistant"))
        .take(8)
    {
        if remaining == 0 {
            break;
        }
        let content: String = content.chars().take(remaining).collect();
        remaining -= content.chars().count();
        result.push(json!({"role":role,"content":content}));
    }
    result.reverse();
    result
}
fn history_plan(q: &str, history: &[serde_json::Value]) -> QueryPlan {
    let mut plan = plan_query(q);
    if plan.terms.len() < 2 || matches!(q, "もっと詳しく" | "箇条書きにして") {
        if let Some(prev) = history
            .iter()
            .rev()
            .find(|m| m["role"] == "user")
            .and_then(|m| m["content"].as_str())
        {
            for (term, _) in plan_query(prev).terms {
                if !plan.terms.iter().any(|(t, _)| t == &term) {
                    plan.terms.push((term, 1.0))
                }
            }
        }
    }
    plan
}

#[cfg(test)]
#[test]
fn follow_up_history_is_bounded_and_deduplicated() {
    let message = |text: &str| serde_json::from_value(json!({"id":"x","role":"user","content":text})).unwrap();
    let history = prior_messages(
        vec![
            message(&"語".repeat(7000)),
            message("量子力学"),
            message("もっと詳しく"),
        ],
        "もっと詳しく",
    );
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["content"].as_str().unwrap().chars().count(), 5996);
    assert!(history_plan("もっと詳しく", &history)
        .terms
        .iter()
        .any(|(t, w)| t == "量子力学" && *w == 1.0));
}
