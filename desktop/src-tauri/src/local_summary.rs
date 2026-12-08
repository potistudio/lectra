//! Deterministic, dependency-free extractive summarizer used when no local LLM / worker is
//! available, so the offline MVP (SPEC-01 §1, §12 P1) can always produce a summary.
//!
//! The output only quotes existing transcript text and cites every quoted segment by
//! `segment_id` + time range; it never invents deadlines, exam scope or names (SPEC-01 §5).

use crate::models::{Citation, Segment, Summary, TranscriptRevision};
use chrono::Utc;
use uuid::Uuid;

pub const EXTRACTIVE_PROVIDER: &str = "local-extractive";
pub const EXTRACTIVE_MODEL_ID: &str = "lectra-extractive-v1";

const GROUP_MAX_CHARS: usize = 2400;
const PICKS_PER_GROUP: usize = 3;
const MAX_BULLETS: usize = 40;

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

pub fn extractive_summary(revision: &TranscriptRevision, template_id: &str) -> Summary {
    let mut bullets: Vec<String> = Vec::new();
    let mut citations: Vec<Citation> = Vec::new();

    'outer: for group in group_segments(&revision.segments, GROUP_MAX_CHARS) {
        for i in pick(&group) {
            if bullets.len() >= MAX_BULLETS {
                break 'outer;
            }
            let seg = group[i];
            bullets.push(format!(
                "- [{}] {} `[seg:{}]`",
                fmt_ts(seg.start_ms),
                text_of(seg),
                seg.segment_id
            ));
            citations.push(Citation {
                revision_id: revision.revision_id.clone(),
                segment_id: seg.segment_id.clone(),
                start_ms: seg.start_ms,
                end_ms: seg.end_ms,
            });
        }
    }

    let body = if bullets.is_empty() {
        "- 対象となる発話セグメントがありません。".to_string()
    } else {
        bullets.join("\n")
    };
    let markdown = format!(
        "### {}\n\n{}\n\n> ※ ローカル抽出要約（LLM未使用）。原文からの抜粋であり、正誤は未確認です。課題期限・試験範囲など原文に明記がない項目は推測せず「不明」として扱ってください。\n",
        template_id, body
    );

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
