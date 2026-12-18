//! Replays the Node `streamGoogle` oracle (scripts/fixtures/google-stream-recorder.ts).
use omk_providers::google_stream::GoogleStream;
use serde_json::Value;

fn corpus() -> Vec<Value> {
    let text = include_str!("fixtures/google-stream.json");
    let fixture: Value = serde_json::from_str(text).unwrap();
    assert_eq!(fixture["schema"], "omk.google-stream.v1");
    let cases = fixture["cases"].as_array().unwrap().clone();
    assert_eq!(cases.len(), 32);
    cases
}

fn run(case: &Value, pieces: &[&str]) -> Vec<Value> {
    let input = &case["input"];
    let mut stream = GoogleStream::new(
        input["provider"].as_str().unwrap(),
        input["model"].as_str().unwrap(),
        0,
    );
    let mut events = Vec::new();
    for piece in pieces {
        events.extend(stream.feed(piece));
    }
    events.extend(stream.finish());
    events
}

#[test]
fn whole_body_matches_node_events() {
    for case in corpus() {
        let sse = case["input"]["sse"].as_str().unwrap();
        assert_eq!(
            Value::from(run(&case, &[sse])),
            case["events"],
            "{}",
            case["id"]
        );
    }
}

#[test]
fn split_body_matches_node_events() {
    for case in corpus() {
        let sse = case["input"]["sse"].as_str().unwrap();
        let chars: Vec<String> = sse.chars().map(String::from).collect();
        let pieces: Vec<&str> = chars.iter().map(String::as_str).collect();
        assert_eq!(
            Value::from(run(&case, &pieces)),
            case["events"],
            "{}",
            case["id"]
        );
    }
}

#[test]
fn missing_and_duplicate_ids_use_name_clock_counter() {
    let body = concat!(
        r#"data: {"candidates":[{"content":{"parts":["#,
        r#"{"functionCall":{"name":"read","args":{}}},"#,
        r#"{"functionCall":{"id":"x","name":"a"}},"#,
        r#"{"functionCall":{"id":"x","name":"b"}}"#,
        r#"]},"finishReason":"STOP"}]}"#,
        "\n\n"
    );
    let mut stream = GoogleStream::new("p", "m", 1700);
    stream.feed(body);
    let events = stream.finish();
    let content = &events.last().unwrap()["message"]["content"];
    let ids: Vec<&str> = (0..3).map(|i| content[i]["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["read_1700_1", "x", "b_1700_2"]);
}
