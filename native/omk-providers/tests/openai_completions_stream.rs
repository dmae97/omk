//! Replays the Node `streamOpenAICompletions` oracle (scripts/fixtures/openai-completions-stream-recorder.ts).
use omk_providers::openai_completions_stream::CompletionsStream;
use serde_json::Value;

/// One recorded response: its body as the reads that delivered it, and how it ended.
struct Wire {
    id: String,
    provider: String,
    model: String,
    base_url: String,
    reads: Vec<Vec<u8>>,
    error: Option<String>,
    aborted: bool,
    events: Value,
}

fn corpus() -> Vec<Wire> {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/openai-completions-stream.json")).unwrap();
    assert_eq!(fixture["schema"], "omk.openai-completions-stream.v1");
    let cases = fixture["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 48);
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
        base_url: input["baseUrl"].as_str().unwrap().into(),
        reads,
        error: end["message"].as_str().map(String::from),
        aborted: end["kind"] == "abort",
        events: case["events"].clone(),
    }
}

fn replay<'a>(wire: &Wire, reads: impl IntoIterator<Item = &'a [u8]>) -> Value {
    let mut stream = CompletionsStream::new(&wire.provider, &wire.model, &wire.base_url);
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
