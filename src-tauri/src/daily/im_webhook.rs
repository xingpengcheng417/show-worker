use base64::Engine;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::Duration;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImPublishPayload {
    /// "wecom" | "wecom_text" | "feishu" | "dingtalk" | "custom"
    pub channel: String,
    pub webhook_url: String,
    pub secret: Option<String>,
    pub title: String,
    pub date_label: String,
    pub markdown: String,
    pub plain_text: String,
    pub custom_headers_json: Option<String>,
    pub custom_body_template: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImPublishResult {
    pub channel: String,
    pub status_code: u16,
    pub detail: String,
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_LEN: usize = 64;
    let mut key_block = [0u8; BLOCK_LEN];
    if key.len() > BLOCK_LEN {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_LEN];
    let mut opad = [0x5cu8; BLOCK_LEN];
    for i in 0..BLOCK_LEN {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let final_hash = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&final_hash);
    out
}

pub fn compute_feishu_sign(timestamp_sec: i64, secret: &str) -> String {
    // 飞书自定义机器人签名规范：key = "{timestamp}\n{secret}"，msg = 空字节串
    let string_to_sign = format!("{timestamp_sec}\n{secret}");
    let mac = hmac_sha256(string_to_sign.as_bytes(), b"");
    base64::engine::general_purpose::STANDARD.encode(mac)
}

pub fn compute_dingtalk_sign(timestamp_ms: i64, secret: &str) -> String {
    // 钉钉自定义机器人加签规范：key = secret，msg = "{timestamp}\n{secret}"，Base64 后做 URL encode
    let string_to_sign = format!("{timestamp_ms}\n{secret}");
    let mac = hmac_sha256(secret.as_bytes(), string_to_sign.as_bytes());
    let b64 = base64::engine::general_purpose::STANDARD.encode(mac);
    urlencoding::encode(&b64).into_owned()
}

fn extract_url_host(url: &str) -> &str {
    let after_scheme = url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(url);
    let host_port = after_scheme.split('/').next().unwrap_or(after_scheme);
    host_port.split(':').next().unwrap_or(host_port)
}

pub fn should_bypass_proxy_for_url(url: &str) -> bool {
    let host = extract_url_host(url).trim().to_ascii_lowercase();
    if host == "localhost"
        || host == "127.0.0.1"
        || host.ends_with(".local")
        || host.ends_with("qyapi.weixin.qq.com")
        || host.ends_with("open.feishu.cn")
        || host.ends_with("oapi.dingtalk.com")
    {
        return true;
    }

    let parts: Vec<u8> = host
        .split('.')
        .filter_map(|p| p.parse::<u8>().ok())
        .collect();
    if parts.len() == 4 {
        let (a, b) = (parts[0], parts[1]);
        if a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && (16..=31).contains(&b)) {
            return true;
        }
    }
    false
}

fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = 0;
    for (idx, ch) in input.char_indices() {
        let next = idx + ch.len_utf8();
        if next > max_bytes.saturating_sub(24) {
            break;
        }
        end = next;
    }
    format!("{}\n...(已截断)", &input[..end])
}

pub fn render_custom_body(template: &str, payload: &ImPublishPayload) -> Result<String, String> {
    let trimmed = template.trim();
    if trimmed.is_empty() {
        return Ok(json!({
            "title": payload.title,
            "date": payload.date_label,
            "markdown": payload.markdown,
            "content": payload.plain_text,
        })
        .to_string());
    }

    // 占位符使用 JSON 字符串转义后的内部值，既支持写 "{{markdown}}" 也支持裸写 {{markdown_json}}
    let esc = |s: &str| -> String {
        let quoted = serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string());
        quoted[1..quoted.len() - 1].to_string()
    };

    let rendered = trimmed
        .replace("{{title}}", &esc(&payload.title))
        .replace("{{date}}", &esc(&payload.date_label))
        .replace("{{markdown}}", &esc(&payload.markdown))
        .replace("{{plainText}}", &esc(&payload.plain_text));

    // 若模板本身旨在产出 JSON，做一次合法性校验便于提前给出友好报错
    if rendered.starts_with('{') || rendered.starts_with('[') {
        serde_json::from_str::<Value>(&rendered)
            .map_err(|e| format!("自定义请求体模板渲染后不是合法 JSON：{e}"))?;
    }
    Ok(rendered)
}

pub async fn publish_report_to_im(payload: ImPublishPayload) -> Result<ImPublishResult, String> {
    let raw_url = payload.webhook_url.trim();
    if raw_url.is_empty() || (!raw_url.starts_with("https://") && !raw_url.starts_with("http://")) {
        return Err("请填写有效的 Webhook 或日报接口地址（http:// 或 https://）".to_string());
    }
    if payload.markdown.trim().is_empty() && payload.plain_text.trim().is_empty() {
        return Err("待投递的日报内容不能为空".to_string());
    }

    let channel = payload.channel.trim().to_ascii_lowercase();
    let secret = payload
        .secret
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut target_url = raw_url.to_string();
    let mut headers_map: HashMap<String, String> = HashMap::new();

    let body_string = match channel.as_str() {
        "wecom" => {
            let content = truncate_utf8_bytes(payload.markdown.trim(), 4000);
            json!({
                "msgtype": "markdown",
                "markdown": { "content": content }
            })
            .to_string()
        }
        "wecom_text" => {
            let content = truncate_utf8_bytes(payload.plain_text.trim(), 2000);
            json!({
                "msgtype": "text",
                "text": { "content": content }
            })
            .to_string()
        }
        "feishu" => {
            // 飞书卡片中的 lark_md 对一级/二级 # 标题支持有限，转成加粗分节效果更美观
            let card_md = payload
                .markdown
                .lines()
                .filter(|line| !line.trim_start().starts_with("# "))
                .map(|line| {
                    let t = line.trim();
                    if let Some(proj) = t.strip_prefix("## ") {
                        format!("\n**▍{}**", proj.trim())
                    } else if let Some(sub) = t.strip_prefix("### ") {
                        format!("**{}**", sub.trim())
                    } else {
                        line.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .to_string();

            let mut obj = json!({
                "msg_type": "interactive",
                "card": {
                    "config": { "wide_screen_mode": true },
                    "header": {
                        "template": "blue",
                        "title": {
                            "tag": "plain_text",
                            "content": payload.title
                        }
                    },
                    "elements": [
                        {
                            "tag": "markdown",
                            "content": if card_md.is_empty() { payload.plain_text.trim() } else { card_md.as_str() }
                        }
                    ]
                }
            });

            if let Some(sec) = secret {
                let ts = Utc::now().timestamp();
                let sign = compute_feishu_sign(ts, sec);
                if let Some(map) = obj.as_object_mut() {
                    map.insert("timestamp".to_string(), json!(ts.to_string()));
                    map.insert("sign".to_string(), json!(sign));
                }
            }
            obj.to_string()
        }
        "dingtalk" => {
            if let Some(sec) = secret {
                let ts_ms = Utc::now().timestamp_millis();
                let sign = compute_dingtalk_sign(ts_ms, sec);
                let sep = if target_url.contains('?') { '&' } else { '?' };
                target_url = format!("{target_url}{sep}timestamp={ts_ms}&sign={sign}");
            }
            json!({
                "msgtype": "markdown",
                "markdown": {
                    "title": payload.title,
                    "text": payload.markdown.trim()
                }
            })
            .to_string()
        }
        "custom" => {
            if let Some(raw_hdr) = payload
                .custom_headers_json
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let parsed_hdr: HashMap<String, Value> = serde_json::from_str(raw_hdr)
                    .map_err(|e| format!("自定义请求头 JSON 格式错误：{e}"))?;
                for (k, v) in parsed_hdr {
                    let val_str = match v {
                        Value::String(s) => s,
                        other => other.to_string(),
                    };
                    headers_map.insert(k, val_str);
                }
            }
            render_custom_body(
                payload.custom_body_template.as_deref().unwrap_or(""),
                &payload,
            )?
        }
        other => {
            return Err(format!("不支持的投递渠道类型: {other}"));
        }
    };

    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .user_agent("ShowWorker-IM-Publisher");

    if should_bypass_proxy_for_url(&target_url) {
        builder = builder.no_proxy();
    }

    let client = builder
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let mut req = client
        .post(&target_url)
        .header("Content-Type", "application/json; charset=utf-8")
        .body(body_string);

    for (k, v) in headers_map {
        req = req.header(k, v);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("请求投递接口失败: {e}"))?;

    let status_code = resp.status().as_u16();
    let resp_text = resp.text().await.unwrap_or_default();

    if !(200..300).contains(&status_code) {
        return Err(format!(
            "接口返回 HTTP {status_code}：{}",
            truncate_utf8_bytes(resp_text.trim(), 300)
        ));
    }

    // 校验企微 / 飞书 / 钉钉业务状态码（HTTP 200 但 errcode != 0 的场景）
    if let Ok(v) = serde_json::from_str::<Value>(&resp_text) {
        if let Some(errcode) = v.get("errcode").and_then(Value::as_i64) {
            if errcode != 0 {
                let errmsg = v
                    .get("errmsg")
                    .and_then(Value::as_str)
                    .unwrap_or("未知业务错误");
                return Err(format!("机器人返回错误 (errcode={errcode})：{errmsg}"));
            }
        }
        if let Some(code) = v
            .get("code")
            .or_else(|| v.get("StatusCode"))
            .and_then(Value::as_i64)
        {
            if code != 0 {
                let msg = v
                    .get("msg")
                    .or_else(|| v.get("StatusMessage"))
                    .and_then(Value::as_str)
                    .unwrap_or("未知业务错误");
                return Err(format!("飞书/接口返回错误 (code={code})：{msg}"));
            }
        }
    }

    Ok(ImPublishResult {
        channel,
        status_code,
        detail: if resp_text.trim().is_empty() {
            "HTTP 200 OK".to_string()
        } else {
            truncate_utf8_bytes(resp_text.trim(), 160)
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_sha256_matches_rfc4231_test_vector_1() {
        let key = [0x0bu8; 20];
        let data = b"Hi There";
        let mac = hmac_sha256(&key, data);
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn proxy_bypass_detects_intranet_and_domestic_webhooks() {
        assert!(should_bypass_proxy_for_url(
            "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc"
        ));
        assert!(should_bypass_proxy_for_url(
            "https://open.feishu.cn/open-apis/bot/v2/hook/abc"
        ));
        assert!(should_bypass_proxy_for_url(
            "https://oapi.dingtalk.com/robot/send?access_token=abc"
        ));
        assert!(should_bypass_proxy_for_url(
            "http://172.17.182.134:8080/api/daily"
        ));
        assert!(should_bypass_proxy_for_url("http://192.168.0.127:9980/hook"));
        assert!(!should_bypass_proxy_for_url(
            "https://hooks.slack.com/services/T00/B00/XXX"
        ));
    }

    #[test]
    fn custom_body_template_escapes_multiline_markdown_safely() {
        let payload = ImPublishPayload {
            channel: "custom".to_string(),
            webhook_url: "http://127.0.0.1:9000/daily".to_string(),
            secret: None,
            title: "工作日报（2026-12-07）".to_string(),
            date_label: "2026-12-07".to_string(),
            markdown: "# 标题\n- 完成 \"A\" 改造".to_string(),
            plain_text: "【标题】\n1. 完成 A 改造".to_string(),
            custom_headers_json: None,
            custom_body_template: Some(
                r#"{"reportDate":"{{date}}","title":"{{title}}","md":"{{markdown}}","text":"{{plainText}}"}"#
                    .to_string(),
            ),
        };
        let body = render_custom_body(
            payload.custom_body_template.as_deref().unwrap(),
            &payload,
        )
        .unwrap();
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["reportDate"], "2026-12-07");
        assert!(parsed["md"].as_str().unwrap().contains("完成 \"A\" 改造"));
    }
}
