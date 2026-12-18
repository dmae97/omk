//! Replays the Node `streamGoogle` oracle (scripts/fixtures/google-stream-recorder.ts).
use omk_providers::google_stream::GoogleStream;
use serde_json::Value;

/// One recorded response: its body as the reads that delivered it, and how it ended.
struct Wire {
    id: String,
    provider: String,
    model: String,
    reads: Vec<Vec<u8>>,
    error: Option<String>,
    aborted: bool,
    events: Value,
}

fn corpus() -> Vec<Wire> {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/google-stream.json")).unwrap();
    assert_eq!(fixture["schema"], "omk.google-stream.v1");
    let cases = fixture["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 44);
    cases.iter().map(wire).collect()
}

fn wire(case: &Value) -> Wire {
    let input = &case["input"];
    let reads = match input["sse"].as_str() {
        Some(sse) => vec![sse.as_bytes().to_vec()],
        None => input["pieces"]
            .as_array()
            .unwrap()
            .iter()
            .map(|piece| serde_json::from_value(piece.clone()).unwrap())
            .collect(),
    };
    let end = &input["end"];
    Wire {
        id: case["id"].as_str().unwrap().into(),
        provider: input["provider"].as_str().unwrap().into(),
        model: input["model"].as_str().unwrap().into(),
        reads,
        error: end["message"].as_str().map(String::from),
        aborted: end["kind"] == "abort",
        events: case["events"].clone(),
    }
}

fn replay<'a>(wire: &Wire, reads: impl IntoIterator<Item = &'a [u8]>) -> Value {
    let mut stream = GoogleStream::new(&wire.provider, &wire.model, 0);
    let mut events = Vec::new();
    for read in reads {
        events.extend(stream.feed(read));
    }
    events.extend(stream.finish(wire.error.clone(), wire.aborted));
    Value::from(events)
}

#[test]
fn recorded_reads_match_node_events() {
    for wire in corpus() {
        let reads = wire.reads.iter().map(Vec::as_slice);
        assert_eq!(replay(&wire, reads), wire.events, "{}", wire.id);
    }
}

/// Read boundaries never change the result, including ones inside a UTF-8 sequence.
#[test]
fn single_byte_reads_match_node_events() {
    for wire in corpus() {
        let bytes = wire.reads.concat();
        let reads = bytes.chunks(1);
        assert_eq!(replay(&wire, reads), wire.events, "{}", wire.id);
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
    stream.feed(body.as_bytes());
    let events = stream.finish(None, false);
    let content = &events.last().unwrap()["message"]["content"];
    let ids: Vec<&str> = (0..3).map(|i| content[i]["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["read_1700_1", "x", "b_1700_2"]);
}

#[test]
fn events_after_a_parse_failure_are_not_emitted() {
    let mut stream = GoogleStream::new("p", "m", 0);
    let first = stream.feed(b"data: {broken\n\ndata: {\"candidates\":[]}\n\n");
    assert_eq!(first.last().unwrap()["type"], "error");
    assert!(stream.feed(b"data: {}\n\n").is_empty());
    assert!(stream.finish(None, false).is_empty());
}
