use super::{
    truncate_chars, BuildDailyPromptPayload, DailyConversation, DailyPromptResult,
    RedactionBreakdown, RedactionConfig,
};
use regex::{Captures, Regex};
use std::collections::BTreeMap;
use std::sync::OnceLock;

pub fn compress_turn_text(text: &str, max_chars: usize) -> String {
    static BASE64_IMG_RE: OnceLock<Regex> = OnceLock::new();
    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    static MULTI_NEWLINE_RE: OnceLock<Regex> = OnceLock::new();

    let b64_re = BASE64_IMG_RE.get_or_init(|| {
        Regex::new(r"data:image/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]{40,}")
            .expect("valid base64 image regex")
    });
    let step1 = b64_re.replace_all(text, "[内嵌图片数据已省略]");

    let fence_re = FENCE_RE.get_or_init(|| {
        Regex::new(r"(?s)```[^\n]*\n(.*?)```").expect("valid code fence regex")
    });
    let step2 = fence_re.replace_all(&step1, |caps: &Captures| {
        let body = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let line_count = body.lines().count();
        if line_count > 15 {
            format!("[代码/日志片段已省略，共 {line_count} 行]")
        } else {
            caps.get(0).map(|m| m.as_str()).unwrap_or("").to_string()
        }
    });

    let nl_re = MULTI_NEWLINE_RE.get_or_init(|| Regex::new(r"\n{3,}").expect("valid nl regex"));
    let normalized = nl_re
        .replace_all(&step2.replace("\r\n", "\n"), "\n\n")
        .trim()
        .to_string();

    truncate_chars(&normalized, max_chars)
}

pub fn redact_text(input: &str, cfg: &RedactionConfig) -> (String, Vec<RedactionBreakdown>) {
    if !cfg.enabled {
        return (input.to_string(), Vec::new());
    }

    static PEM_RE: OnceLock<Regex> = OnceLock::new();
    static TOKEN_RE: OnceLock<Regex> = OnceLock::new();
    static BEARER_RE: OnceLock<Regex> = OnceLock::new();
    static KV_SECRET_RE: OnceLock<Regex> = OnceLock::new();
    static INTERNAL_IP_RE: OnceLock<Regex> = OnceLock::new();
    static EMAIL_RE: OnceLock<Regex> = OnceLock::new();
    static PHONE_RE: OnceLock<Regex> = OnceLock::new();

    let mut current = input.to_string();
    let mut breakdown: Vec<RedactionBreakdown> = Vec::new();

    if cfg.mask_secrets {
        let mut secret_hits = 0usize;

        let pem_re = PEM_RE.get_or_init(|| {
            Regex::new(
                r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
            )
            .expect("valid pem regex")
        });
        let c = pem_re.find_iter(&current).count();
        if c > 0 {
            secret_hits += c;
            current = pem_re.replace_all(&current, "[REDACTED_PRIVATE_KEY]").into_owned();
        }

        let token_re = TOKEN_RE.get_or_init(|| {
            Regex::new(
                r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b|\bAIza[0-9A-Za-z_-]{30,}\b",
            )
            .expect("valid token regex")
        });
        let c = token_re.find_iter(&current).count();
        if c > 0 {
            secret_hits += c;
            current = token_re.replace_all(&current, "[REDACTED_TOKEN]").into_owned();
        }

        let bearer_re = BEARER_RE.get_or_init(|| {
            Regex::new(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}").expect("valid bearer regex")
        });
        let c = bearer_re.find_iter(&current).count();
        if c > 0 {
            secret_hits += c;
            current = bearer_re
                .replace_all(&current, "${1}[REDACTED_TOKEN]")
                .into_owned();
        }

        let kv_re = KV_SECRET_RE.get_or_init(|| {
            Regex::new(
                r#"(?i)\b((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|private[_-]?key|client[_-]?secret)\s*[:=]\s*["'`]?)([^\s"',;`\)\]}]{4,})"#,
            )
            .expect("valid kv secret regex")
        });
        let c = kv_re.find_iter(&current).count();
        if c > 0 {
            secret_hits += c;
            current = kv_re
                .replace_all(&current, "${1}[REDACTED_SECRET]")
                .into_owned();
        }

        if secret_hits > 0 {
            breakdown.push(RedactionBreakdown {
                category: "密钥与密码".to_string(),
                count: secret_hits,
            });
        }
    }

    if cfg.mask_internal_ips {
        let ip_re = INTERNAL_IP_RE.get_or_init(|| {
            Regex::new(
                r"\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b",
            )
            .expect("valid internal ip regex")
        });
        let c = ip_re.find_iter(&current).count();
        if c > 0 {
            current = ip_re.replace_all(&current, "[INTERNAL_IP]").into_owned();
            breakdown.push(RedactionBreakdown {
                category: "内网 IP".to_string(),
                count: c,
            });
        }
    }

    if cfg.mask_contacts {
        let mut contact_hits = 0usize;

        let email_re = EMAIL_RE.get_or_init(|| {
            Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
                .expect("valid email regex")
        });
        let c = email_re.find_iter(&current).count();
        if c > 0 {
            contact_hits += c;
            current = email_re.replace_all(&current, "[REDACTED_EMAIL]").into_owned();
        }

        let phone_re = PHONE_RE
            .get_or_init(|| Regex::new(r"\b1[3-9]\d{9}\b").expect("valid phone regex"));
        let c = phone_re.find_iter(&current).count();
        if c > 0 {
            contact_hits += c;
            current = phone_re.replace_all(&current, "[REDACTED_PHONE]").into_owned();
        }

        if contact_hits > 0 {
            breakdown.push(RedactionBreakdown {
                category: "邮箱与手机号".to_string(),
                count: contact_hits,
            });
        }
    }

    let mut custom_hits = 0usize;
    for kw in &cfg.custom_keywords {
        let word = kw.trim();
        if word.is_empty() {
            continue;
        }
        let pattern = format!("(?i){}", regex::escape(word));
        if let Ok(re) = Regex::new(&pattern) {
            let c = re.find_iter(&current).count();
            if c > 0 {
                custom_hits += c;
                current = re.replace_all(&current, "[REDACTED_CUSTOM]").into_owned();
            }
        }
    }
    if custom_hits > 0 {
        breakdown.push(RedactionBreakdown {
            category: "自定义敏感词".to_string(),
            count: custom_hits,
        });
    }

    (current, breakdown)
}

fn build_template_header(date_label: &str, template_id: &str, custom_instruction: Option<&str>) -> String {
    let base = match template_id {
        "concise_standup" => format!(
            "请根据下方我在 {date_label} 期间的多工具工作对话记录，帮我整理一份**简洁精炼的工作日报**（输出标准 Markdown）。\n\
要求：\n\
1. 严格按项目使用 `## 项目名称` 分节，每个项目下用 2~4 条简洁要点概括核心进展与结果；\n\
2. 合并重复排查过程，只保留最终落地成果、关键结论和明确待办；\n\
3. 严禁编造对话中未出现的工作内容；若出现 `[REDACTED_*]` 或 `[INTERNAL_IP]` 占位符请直接跳过或泛化描述，不要追问。\n"
        ),
        "weekly_review" => format!(
            "请根据下方我在 {date_label} 期间的多工具工作对话记录，帮我总结一份**按项目归类的周期工作周报**（输出标准 Markdown）。\n\
要求：\n\
1. 顶层标题使用 `# 工作周报（{date_label}）`，随后按 `## 项目名称` 分节；\n\
2. 每个项目下按以下子项分点列出（若某项无内容可省略）：\n\
   - **核心成果与交付**：列出已完成的功能、修复、文档或发布；\n\
   - **关键技术难点与排查**：提炼根因与解决方案；\n\
   - **下阶段计划与风险**：列出待推进事项和潜在阻塞；\n\
3. 去除无意义寒暄和零碎调试日志，语言专业克制，不编造事实。\n"
        ),
        _ => format!(
            "请根据下方我在 {date_label} 期间的反重力 / Codex / ChatGPT 工作对话记录，帮我整理一份**按项目分点列出的中文工作日报**（请直接输出干净的 Markdown，方便我直接保存到编辑器中）。\n\
输出规范：\n\
1. 顶层标题使用 `# 工作日报（{date_label}）`；\n\
2. 严格按项目使用二级标题 `## 项目名称` 分节；\n\
3. 每个项目下按以下结构分点列出（若某小节无内容可省略，不要凑字数）：\n\
   - **今日完成**：以动宾短语分点概括具体落地的功能、修复、评审、发布或调研结论；\n\
   - **问题排查与解决**：如有关键 Bug / 线上或环境问题，简述根因与解决方式；\n\
   - **进行中 / 明日计划**：明确尚未收尾或下一步待推进的工作；\n\
   - **风险与阻塞**：如有需要协调或注意的风险点请简要列出；\n\
4. 自动合并同一事项的多轮讨论，忽略琐碎命令行过程与无意义寒暄，严禁编造素材中未提及的内容。\n"
        ),
    };

    if let Some(extra) = custom_instruction.map(str::trim).filter(|s| !s.is_empty()) {
        format!("{base}\n补充要求：{extra}\n")
    } else {
        base
    }
}

pub fn build_daily_prompt(payload: &BuildDailyPromptPayload) -> DailyPromptResult {
    let header = build_template_header(
        &payload.date_label,
        &payload.template_id,
        payload.custom_instruction.as_deref(),
    );

    if payload.conversations.is_empty() {
        return DailyPromptResult {
            prompt: format!("{header}\n（尚未勾选任何工作对话记录，请先在左侧选择至少一条会话）"),
            char_count: header.chars().count(),
            project_count: 0,
            conversation_count: 0,
            total_redactions: 0,
            redaction_breakdown: Vec::new(),
            truncated: false,
        };
    }

    // 按项目名称分组
    let mut grouped: BTreeMap<String, Vec<&DailyConversation>> = BTreeMap::new();
    for conv in &payload.conversations {
        let proj = if conv.project_name.trim().is_empty() {
            "通用 / 未归类".to_string()
        } else {
            conv.project_name.trim().to_string()
        };
        grouped.entry(proj).or_default().push(conv);
    }

    let max_total = payload.max_chars.clamp(3000, 60000);
    let header_chars = header.chars().count() + 64;
    let body_budget = max_total.saturating_sub(header_chars).max(1500);
    let project_count = grouped.len();
    let per_project_budget = (body_budget / project_count.max(1)).max(800);

    let mut raw_material = String::new();
    raw_material.push_str("\n---\n以下为原始工作对话素材（已按项目归类并压缩）：\n");

    let mut truncated = false;

    for (project, mut convs) in grouped {
        convs.sort_by(|a, b| a.started_at.cmp(&b.started_at));
        let mut proj_buf = String::new();
        proj_buf.push_str(&format!("\n### 项目：{project}\n"));

        let per_conv_budget = (per_project_budget / convs.len().max(1)).max(350);

        for conv in convs {
            let mut conv_buf = String::new();
            conv_buf.push_str(&format!(
                "\n#### [{}] {}（{}）\n",
                conv.source.display_label(),
                conv.title,
                conv.started_at
            ));

            let max_turn_chars = (per_conv_budget / conv.turns.len().clamp(1, 8)).clamp(160, 1200);
            for turn in &conv.turns {
                let role_label = if turn.role == "user" { "我" } else { "AI" };
                let compact = compress_turn_text(&turn.text, max_turn_chars);
                if compact.is_empty() {
                    continue;
                }
                let line = format!("- **{role_label}**：{compact}\n");
                if conv_buf.chars().count() + line.chars().count() > per_conv_budget {
                    conv_buf.push_str("- *（该会话其余轮次因篇幅预算已省略）*\n");
                    truncated = true;
                    break;
                }
                conv_buf.push_str(&line);
            }

            if proj_buf.chars().count() + conv_buf.chars().count() > per_project_budget + 200 {
                proj_buf.push_str("\n*（该项目其余会话因字数预算已省略）*\n");
                truncated = true;
                break;
            }
            proj_buf.push_str(&conv_buf);
        }

        raw_material.push_str(&proj_buf);
    }

    let (sanitized_material, breakdown) = redact_text(&raw_material, &payload.redaction);
    let total_redactions: usize = breakdown.iter().map(|b| b.count).sum();
    let final_prompt = format!("{header}{sanitized_material}");
    let char_count = final_prompt.chars().count();

    DailyPromptResult {
        prompt: final_prompt,
        char_count,
        project_count,
        conversation_count: payload.conversations.len(),
        total_redactions,
        redaction_breakdown: breakdown,
        truncated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daily::{ConversationSource, DailyTurn};

    #[test]
    fn redact_secrets_internal_ips_and_custom_keywords() {
        let text = "连接 172.17.182.134，password=Ly123456，token ghp_1234567890abcdefghij12345，邮箱 dev@example.com，项目内部代号 AlphaSecret。";
        let cfg = RedactionConfig {
            enabled: true,
            mask_secrets: true,
            mask_internal_ips: true,
            mask_contacts: true,
            custom_keywords: vec!["AlphaSecret".to_string()],
        };
        let (out, breakdown) = redact_text(text, &cfg);
        assert!(!out.contains("172.17.182.134"));
        assert!(!out.contains("Ly123456"));
        assert!(!out.contains("ghp_1234567890"));
        assert!(!out.contains("dev@example.com"));
        assert!(!out.contains("AlphaSecret"));
        assert!(out.contains("[INTERNAL_IP]"));
        assert!(out.contains("[REDACTED_SECRET]"));
        assert!(out.contains("[REDACTED_TOKEN]"));
        assert!(out.contains("[REDACTED_CUSTOM]"));
        assert_eq!(breakdown.len(), 4);
    }

    #[test]
    fn compress_collapses_long_code_fence() {
        let mut big = String::from("说明：\n```rust\n");
        for i in 0..25 {
            big.push_str(&format!("let x_{i} = {i};\n"));
        }
        big.push_str("```\n结束");
        let compact = compress_turn_text(&big, 1000);
        assert!(compact.contains("代码/日志片段已省略"));
        assert!(!compact.contains("let x_20"));
    }

    #[test]
    fn build_prompt_groups_by_project() {
        let payload = BuildDailyPromptPayload {
            date_label: "2026-12-04".to_string(),
            template_id: "project_bullets".to_string(),
            max_chars: 12000,
            custom_instruction: None,
            redaction: RedactionConfig::default(),
            conversations: vec![
                DailyConversation {
                    id: "c1".to_string(),
                    source: ConversationSource::Antigravity,
                    title: "修复导出".to_string(),
                    project_name: "show-worker".to_string(),
                    started_at: "2026-12-04 09:00:00".to_string(),
                    updated_at: "2026-12-04 09:30:00".to_string(),
                    turn_count: 1,
                    char_count: 20,
                    preview: "完成".to_string(),
                    turns: vec![DailyTurn {
                        role: "user".to_string(),
                        text: "修复导出问题".to_string(),
                        timestamp: "2026-12-04 09:00:00".to_string(),
                    }],
                },
                DailyConversation {
                    id: "c2".to_string(),
                    source: ConversationSource::Codex,
                    title: "慢查询".to_string(),
                    project_name: "HES2".to_string(),
                    started_at: "2026-12-04 10:00:00".to_string(),
                    updated_at: "2026-12-04 10:20:00".to_string(),
                    turn_count: 1,
                    char_count: 20,
                    preview: "完成".to_string(),
                    turns: vec![DailyTurn {
                        role: "assistant".to_string(),
                        text: "已优化 192.168.1.10 上的索引".to_string(),
                        timestamp: "2026-12-04 10:20:00".to_string(),
                    }],
                },
            ],
        };
        let res = build_daily_prompt(&payload);
        assert_eq!(res.project_count, 2);
        assert_eq!(res.total_redactions, 1);
        assert!(res.prompt.contains("### 项目：show-worker"));
        assert!(res.prompt.contains("### 项目：HES2"));
        assert!(!res.prompt.contains("192.168.1.10"));
    }
}
