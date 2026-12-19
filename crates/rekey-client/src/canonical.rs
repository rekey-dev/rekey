use serde_json::Value;

/// RFC 8785 (JCS) encoding of a parsed JSON value.
pub(crate) fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_value(value, &mut out);
    out
}

fn write_value(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_number(n, out),
        Value::String(s) => write_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(key, out);
                out.push(':');
                write_value(item, out);
            }
            out.push('}');
        }
    }
}

// The signer is JavaScript, where every number is an IEEE 754 double, so
// integers are formatted through f64 too and print exactly as the signer saw them.
fn write_number(n: &serde_json::Number, out: &mut String) {
    let double = n.as_f64().unwrap_or(f64::NAN);
    out.push_str(ryu_js::Buffer::new().format(double));
}

// serde_json escapes exactly the set RFC 8785 requires, with lowercase hex.
fn write_string(s: &str, out: &mut String) {
    out.push_str(&serde_json::to_string(s).unwrap_or_default());
}

#[cfg(test)]
mod tests {
    use super::canonical_json;

    #[test]
    fn matches_the_rfc_8785_sample() {
        let input = r#"{
            "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
            "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
            "literals": [null, true, false]
        }"#;
        let value: serde_json::Value = serde_json::from_str(input).unwrap();
        assert_eq!(
            canonical_json(&value),
            r#"{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}"#
        );
    }

    #[test]
    fn sorts_keys_by_utf16_code_units() {
        let value = serde_json::json!({ "\u{1F600}": 1, "\u{FB33}": 2, "a": 3, "10": 4, "1": 5 });
        assert_eq!(
            canonical_json(&value),
            "{\"1\":5,\"10\":4,\"a\":3,\"\u{1F600}\":1,\"\u{FB33}\":2}"
        );
    }

    #[test]
    fn formats_integers_as_javascript_does() {
        let value = serde_json::json!([0, -0.0, 100, 1e21, 9007199254740993u64]);
        assert_eq!(canonical_json(&value), "[0,0,100,1e+21,9007199254740992]");
    }
}
