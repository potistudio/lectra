//! Deterministic, dependency-free extractive summarizer used when no local LLM / worker is
//! available, so the offline MVP (SPEC-01 §1, §12 P1) can always produce a summary.
//!
//! The output only quotes existing transcript text and cites every quoted segment by
//! `segment_id` + time range; it never invents deadlines, exam scope or names (SPEC-01 §5).
//!
//! Each template keeps to its purpose: 「課題・試験情報」 quotes only coursework / exam talk (or says
//! plainly that there was none), 「重要語句」 prefers defining sentences, and 「復習問題」 says that
//! writing questions needs an AI engine instead of passing off excerpts as questions.

use crate::models::{Citation, Segment, Summary, TranscriptRevision};
use chrono::Utc;
use uuid::Uuid;

pub const EXTRACTIVE_PROVIDER: &str = "local-extractive";
pub const EXTRACTIVE_MODEL_ID: &str = "lectra-extractive-v1";

const GROUP_MAX_CHARS: usize = 2400;
const PICKS_PER_GROUP: usize = 3;
const MAX_BULLETS: usize = 40;
const MAX_ASSIGNMENT_BULLETS: usize = 20;

pub const TEMPLATE_ASSIGNMENTS: &str = "課題・試験情報";
pub const TEMPLATE_KEYWORDS: &str = "重要語句";
pub const TEMPLATE_REVIEW: &str = "復習問題";
pub const NO_ASSIGNMENT_MESSAGE: &str = "課題・試験に関する明確な言及は見つかりませんでした。";

/// Words that signal coursework / exam / grading talk (same list as `lectra_core`).
const ASSIGNMENT_KEYWORDS: &[&str] = &[
    "課題", "宿題", "レポート", "提出", "締切", "締め切り", "〆切", "しめきり", "期限", "期日", "試験", "テスト",
    "小テスト", "中間", "期末", "出題", "範囲", "評価", "成績", "採点", "配点", "単位", "出席", "持ち込み", "再試",
    "追試", "発表", "プレゼン", "までに", "提出物", "課します", "manaba", "moodle", "classroom", "lms",
    "assignment", "homework", "report", "deadline", "due", "exam", "quiz", "midterm", "final", "grading", "submit",
];
/// Phrases that usually introduce a definition or a key term.
const DEFINITION_CUES: &[&str] = &["とは", "という", "と呼", "定義", "意味", "重要", "ポイント", "キーワード", "覚えて"];

pub fn mentions_assignment(text: &str) -> bool {
    let lower = text.to_lowercase();
    ASSIGNMENT_KEYWORDS.iter().any(|k| lower.contains(k))
}

fn text_of(seg: &Segment) -> &str {
    seg.edited.as_deref().unwrap_or(&seg.verbatim).trim()
}

fn fmt_ts(ms: i64) -> String {
    let ms = ms.max(0);
    let h = ms / 3_600_000;
    let m = (ms % 3_600_000) / 60_000;
    let s = (ms % 60_000) / 1000;
    if h > 0 {
        format!("{:02}:{:02}:{:02}", h, m, s)
    } else {
        format!("{:02}:{:02}", m, s)
    }
}

/// Split segments along utterance boundaries without breaking a segment.
pub fn group_segments(segments: &[Segment], max_chars: usize) -> Vec<Vec<&Segment>> {
    let mut groups: Vec<Vec<&Segment>> = Vec::new();
    let mut current: Vec<&Segment> = Vec::new();
    let mut len = 0usize;
    for seg in segments {
        let l = text_of(seg).chars().count();
        if !current.is_empty() && len + l > max_chars {
            groups.push(std::mem::take(&mut current));
            len = 0;
        }
        current.push(seg);
        len += l;
    }
    if !current.is_empty() {
        groups.push(current);
    }
    groups
}

/// Pick the most informative segments of a group (longest distinct text), keep time order.
fn pick(group: &[&Segment]) -> Vec<usize> {
    let mut idx: Vec<usize> = (0..group.len())
        .filter(|&i| text_of(group[i]).chars().count() >= 4)
        .collect();
    idx.sort_by(|&a, &b| {
        text_of(group[b])
            .chars()
            .count()
            .cmp(&text_of(group[a]).chars().count())
            .then(a.cmp(&b))
    });
    let mut chosen: Vec<usize> = Vec::new();
    for i in idx {
        if chosen.len() >= PICKS_PER_GROUP {
            break;
        }
        if !chosen.iter().any(|&c| text_of(group[c]) == text_of(group[i])) {
            chosen.push(i);
        }
    }
    chosen.sort_unstable();
    chosen
}

fn bullet(seg: &Segment) -> String {
    format!("- {} [{}]", text_of(seg), fmt_ts(seg.start_ms))
}

/// Default extractive picks: the most informative segments of each part, in time order.
fn general_picks(revision: &TranscriptRevision) -> Vec<&Segment> {
    let mut out = Vec::new();
    for group in group_segments(&revision.segments, GROUP_MAX_CHARS) {
        for i in pick(&group) {
            if out.len() >= MAX_BULLETS {
                return out;
            }
            out.push(group[i]);
        }
    }
    out
}

pub fn extractive_summary(revision: &TranscriptRevision, template_id: &str) -> Summary {
    let note = "> ※ ローカル抽出要約（LLM 未使用）。原文からの抜粋であり、正誤は未確認です。";
    let (intro, picked): (Option<&str>, Vec<&Segment>) = match template_id {
        TEMPLATE_ASSIGNMENTS => (
            None,
            revision
                .segments
                .iter()
                .filter(|s| !text_of(s).is_empty() && mentions_assignment(text_of(s)))
                .take(MAX_ASSIGNMENT_BULLETS)
                .collect(),
        ),
        TEMPLATE_KEYWORDS => {
            let defs: Vec<&Segment> = revision
                .segments
                .iter()
                .filter(|s| text_of(s).chars().count() >= 6 && DEFINITION_CUES.iter().any(|c| text_of(s).contains(c)))
                .take(MAX_BULLETS)
                .collect();
            if defs.is_empty() {
                (Some("用語の説明らしい発言が見つからなかったため、主な発言を抜粋します。"), general_picks(revision))
            } else {
                (Some("用語や定義を説明している発言の抜粋です。"), defs)
            }
        }
        TEMPLATE_REVIEW => (
            Some("復習問題の作成には AI 要約エンジン（Ollama など）が必要です。代わりに復習の手がかりになる発言を抜粋します。"),
            general_picks(revision),
        ),
        _ => (None, general_picks(revision)),
    };

    let citations: Vec<Citation> = picked
        .iter()
        .map(|seg| Citation {
            revision_id: revision.revision_id.clone(),
            segment_id: seg.segment_id.clone(),
            start_ms: seg.start_ms,
            end_ms: seg.end_ms,
        })
        .collect();
    // The heading keeps exports readable; the session screen hides it under the card title.
    let heading = if template_id == "lecture_summary" { "講義要約" } else { template_id };
    let markdown = if template_id == TEMPLATE_ASSIGNMENTS && picked.is_empty() {
        format!("{NO_ASSIGNMENT_MESSAGE}\n")
    } else if picked.is_empty() {
        format!("## {heading}\n\n- 対象となる発話セグメントがありません。\n\n{note}\n")
    } else {
        let body = picked.iter().map(|s| bullet(s)).collect::<Vec<_>>().join("\n");
        let intro = intro.map(|t| format!("{t}\n\n")).unwrap_or_default();
        format!("## {heading}\n\n{intro}{body}\n\n{note}\n")
    };

    Summary {
        summary_id: Uuid::new_v4().to_string(),
        session_id: revision.session_id.clone(),
        revision_id: revision.revision_id.clone(),
        created_at: Utc::now().to_rfc3339(),
        provider: EXTRACTIVE_PROVIDER.into(),
        model_id: EXTRACTIVE_MODEL_ID.into(),
        template_id: template_id.into(),
        markdown,
        citations,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{TranscriptMode, TranscriptOrigin};

    fn revision(texts: &[&str]) -> TranscriptRevision {
        TranscriptRevision {
            revision_id: "r".into(),
            session_id: "s".into(),
            parent_revision_id: None,
            created_at: String::new(),
            origin: TranscriptOrigin::Asr,
            model_id: None,
            model_revision: None,
            runtime: None,
            transcript_mode: TranscriptMode::Verbatim,
            segments: texts
                .iter()
                .enumerate()
                .map(|(i, t)| Segment {
                    segment_id: format!("seg{i}"),
                    start_ms: i as i64 * 65_000,
                    end_ms: i as i64 * 65_000 + 5_000,
                    speaker_id: None,
                    speaker_kind: "unknown".into(),
                    language: None,
                    verbatim: (*t).into(),
                    clean: None,
                    edited: None,
                    words: vec![],
                })
                .collect(),
        }
    }

    #[test]
    fn assignment_template_quotes_only_coursework_talk() {
        let rev = revision(&["光合成の仕組みを説明します", "レポートは来週金曜までに提出", "葉緑体の構造です"]);
        let s = extractive_summary(&rev, TEMPLATE_ASSIGNMENTS);
        assert_eq!(s.citations.len(), 1);
        assert_eq!(s.citations[0].segment_id, "seg1");
        assert!(s.markdown.contains("- レポートは来週金曜までに提出 [01:05]"));
        assert!(!s.markdown.contains("光合成"));
        assert!(!s.markdown.contains("seg1"), "no raw segment ids in readable notes");
    }

    #[test]
    fn assignment_template_without_mentions_says_so_plainly() {
        let rev = revision(&["光合成の仕組みを説明します", "葉緑体の構造です"]);
        let s = extractive_summary(&rev, TEMPLATE_ASSIGNMENTS);
        assert_eq!(s.markdown.trim(), NO_ASSIGNMENT_MESSAGE);
        assert!(s.citations.is_empty());
    }

    #[test]
    fn keyword_and_review_templates_are_honest_about_their_limits() {
        let rev = revision(&["今日は天気がいいですね", "光合成とは光で糖を作る反応です"]);
        let k = extractive_summary(&rev, TEMPLATE_KEYWORDS);
        assert!(k.markdown.contains("光合成とは"));
        assert!(!k.markdown.contains("天気"));
        let r = extractive_summary(&rev, TEMPLATE_REVIEW);
        assert!(r.markdown.contains("AI 要約エンジン"));
        let l = extractive_summary(&rev, "講義要約");
        assert!(l.markdown.contains("[01:05]") && l.citations.len() == 2);
    }
}
