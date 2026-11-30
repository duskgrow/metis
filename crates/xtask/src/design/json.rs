//! Minimal JSON reader/writer for design run state.
//!
//! `xtask` is deliberately dependency-free (ADR-0002), so this covers only the
//! JSON shapes the design commands read and write: objects, arrays, strings,
//! numbers, booleans and null.

use std::fmt::Write as _;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
}

impl Value {
    pub fn get(&self, key: &str) -> Option<&Value> {
        let Self::Object(entries) = self else {
            return None;
        };
        entries
            .iter()
            .find_map(|(name, value)| (name == key).then_some(value))
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(value) => Some(*value),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[Value]> {
        match self {
            Self::Array(values) => Some(values),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&[(String, Value)]> {
        match self {
            Self::Object(entries) => Some(entries),
            _ => None,
        }
    }
}

pub fn parse(input: &str) -> Result<Value, String> {
    let mut parser = Parser {
        bytes: input.as_bytes(),
        position: 0,
    };
    let value = parser.value()?;
    parser.skip_whitespace();
    if parser.position != parser.bytes.len() {
        return Err(format!(
            "unexpected trailing input at byte {}",
            parser.position
        ));
    }
    Ok(value)
}

pub fn to_string(value: &Value) -> String {
    let mut output = String::new();
    write_value(&mut output, value);
    output
}

fn write_value(output: &mut String, value: &Value) {
    match value {
        Value::Null => output.push_str("null"),
        Value::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
        Value::Number(value) => output.push_str(value),
        Value::String(value) => write_string(output, value),
        Value::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                write_value(output, value);
            }
            output.push(']');
        }
        Value::Object(entries) => {
            output.push('{');
            for (index, (key, value)) in entries.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                write_string(output, key);
                output.push(':');
                write_value(output, value);
            }
            output.push('}');
        }
    }
}

fn write_string(output: &mut String, value: &str) {
    output.push('"');
    for character in value.chars() {
        match character {
            '"' => output.push_str("\\\""),
            '\\' => output.push_str("\\\\"),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            character if (character as u32) < 0x20 => {
                write!(output, "\\u{:04x}", character as u32).expect("write a JSON escape");
            }
            character => output.push(character),
        }
    }
    output.push('"');
}

struct Parser<'a> {
    bytes: &'a [u8],
    position: usize,
}

impl Parser<'_> {
    fn value(&mut self) -> Result<Value, String> {
        self.skip_whitespace();
        match self.peek() {
            Some(b'{') => self.object(),
            Some(b'[') => self.array(),
            Some(b'"') => self.string().map(Value::String),
            Some(b't') => {
                self.literal("true")?;
                Ok(Value::Bool(true))
            }
            Some(b'f') => {
                self.literal("false")?;
                Ok(Value::Bool(false))
            }
            Some(b'n') => {
                self.literal("null")?;
                Ok(Value::Null)
            }
            Some(b'-' | b'0'..=b'9') => self.number(),
            Some(byte) => Err(format!(
                "unexpected byte {:?} at byte {}",
                byte as char, self.position
            )),
            None => Err("unexpected end of JSON".to_owned()),
        }
    }

    fn object(&mut self) -> Result<Value, String> {
        self.expect(b'{')?;
        let mut entries = Vec::new();
        self.skip_whitespace();
        if self.consume(b'}') {
            return Ok(Value::Object(entries));
        }
        loop {
            self.skip_whitespace();
            let key = self.string()?;
            self.skip_whitespace();
            self.expect(b':')?;
            let value = self.value()?;
            entries.push((key, value));
            self.skip_whitespace();
            if self.consume(b'}') {
                return Ok(Value::Object(entries));
            }
            self.expect(b',')?;
        }
    }

    fn array(&mut self) -> Result<Value, String> {
        self.expect(b'[')?;
        let mut values = Vec::new();
        self.skip_whitespace();
        if self.consume(b']') {
            return Ok(Value::Array(values));
        }
        loop {
            values.push(self.value()?);
            self.skip_whitespace();
            if self.consume(b']') {
                return Ok(Value::Array(values));
            }
            self.expect(b',')?;
        }
    }

    fn string(&mut self) -> Result<String, String> {
        self.expect(b'"')?;
        let mut value = String::new();
        loop {
            let Some(byte) = self.next() else {
                return Err("unterminated JSON string".to_owned());
            };
            match byte {
                b'"' => return Ok(value),
                b'\\' => {
                    let Some(escape) = self.next() else {
                        return Err("unterminated JSON escape".to_owned());
                    };
                    match escape {
                        b'"' => value.push('"'),
                        b'\\' => value.push('\\'),
                        b'/' => value.push('/'),
                        b'b' => value.push('\u{0008}'),
                        b'f' => value.push('\u{000c}'),
                        b'n' => value.push('\n'),
                        b'r' => value.push('\r'),
                        b't' => value.push('\t'),
                        b'u' => value.push(self.unicode_escape()?),
                        other => {
                            return Err(format!("invalid JSON escape \\{}", other as char));
                        }
                    }
                }
                byte if byte < 0x20 => {
                    return Err(format!("control byte {byte:#04x} in JSON string"));
                }
                byte if byte < 0x80 => value.push(byte as char),
                _ => {
                    // The scanner reads bytes, but JSON strings are UTF-8. Decode
                    // the whole scalar from the byte that was just consumed so a
                    // maintainer's Chinese quote survives the pick -> packet path.
                    let start = self.position - 1;
                    let rest = std::str::from_utf8(&self.bytes[start..])
                        .map_err(|_| "invalid UTF-8 in JSON string".to_owned())?;
                    let character = rest
                        .chars()
                        .next()
                        .ok_or_else(|| "truncated UTF-8 in JSON string".to_owned())?;
                    value.push(character);
                    self.position = start + character.len_utf8();
                }
            }
        }
    }

    fn unicode_escape(&mut self) -> Result<char, String> {
        let first = self.hex_quad()?;
        if (0xd800..=0xdbff).contains(&first) {
            self.expect(b'\\')?;
            self.expect(b'u')?;
            let second = self.hex_quad()?;
            if !(0xdc00..=0xdfff).contains(&second) {
                return Err("invalid UTF-16 surrogate pair".to_owned());
            }
            let scalar = 0x10000 + (u32::from(first - 0xd800) << 10) + u32::from(second - 0xdc00);
            return char::from_u32(scalar).ok_or_else(|| "invalid Unicode scalar".to_owned());
        }
        char::from_u32(u32::from(first)).ok_or_else(|| "invalid Unicode scalar".to_owned())
    }

    fn hex_quad(&mut self) -> Result<u16, String> {
        let mut value = 0u16;
        for _ in 0..4 {
            let Some(byte) = self.next() else {
                return Err("truncated JSON Unicode escape".to_owned());
            };
            let digit = match byte {
                b'0'..=b'9' => byte - b'0',
                b'a'..=b'f' => byte - b'a' + 10,
                b'A'..=b'F' => byte - b'A' + 10,
                _ => return Err("invalid JSON Unicode escape".to_owned()),
            };
            value = (value << 4) | u16::from(digit);
        }
        Ok(value)
    }

    fn number(&mut self) -> Result<Value, String> {
        let start = self.position;
        self.consume(b'-');
        if self.consume(b'0') {
            // A leading zero ends the integer part.
        } else {
            self.digits_one_or_more()?;
        }
        if self.consume(b'.') {
            self.digits_one_or_more()?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.position += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.position += 1;
            }
            self.digits_one_or_more()?;
        }
        let raw = std::str::from_utf8(&self.bytes[start..self.position])
            .map_err(|_| "non-UTF-8 JSON number".to_owned())?;
        Ok(Value::Number(raw.to_owned()))
    }

    fn digits_one_or_more(&mut self) -> Result<(), String> {
        let start = self.position;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.position += 1;
        }
        if self.position == start {
            Err(format!("expected a digit at byte {}", self.position))
        } else {
            Ok(())
        }
    }

    fn literal(&mut self, literal: &str) -> Result<(), String> {
        if self.bytes[self.position..].starts_with(literal.as_bytes()) {
            self.position += literal.len();
            Ok(())
        } else {
            Err(format!("expected {literal:?} at byte {}", self.position))
        }
    }

    fn skip_whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.position += 1;
        }
    }

    fn expect(&mut self, expected: u8) -> Result<(), String> {
        if self.consume(expected) {
            Ok(())
        } else {
            Err(format!(
                "expected {:?} at byte {}",
                expected as char, self.position
            ))
        }
    }

    fn consume(&mut self, expected: u8) -> bool {
        if self.peek() == Some(expected) {
            self.position += 1;
            true
        } else {
            false
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.position).copied()
    }

    fn next(&mut self) -> Option<u8> {
        let byte = self.peek()?;
        self.position += 1;
        Some(byte)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_the_state_shape() {
        let input = r#"{"schema":1,"required_states":["pending","decided"],"artifacts":{"brief":{"path":"brief.md","sha256":"abc"}}}"#;
        let value = parse(input).expect("parse state JSON");
        assert_eq!(value.get("schema"), Some(&Value::Number("1".to_owned())));
        assert_eq!(to_string(&value), input);
    }

    #[test]
    fn decodes_escaped_and_non_ascii_strings() {
        let value = parse(r#"{"text":"\u4f60\u597d\n\"ok\""}"#).expect("parse escapes");
        assert_eq!(
            value.get("text").and_then(Value::as_str),
            Some("你好\n\"ok\"")
        );
    }

    #[test]
    fn decodes_raw_utf8_strings() {
        let input = r#"{"quote":["密度和使用体验优先"]}"#;
        let value = parse(input).expect("parse UTF-8 JSON");
        assert_eq!(
            value
                .get("quote")
                .and_then(Value::as_array)
                .and_then(|lines| lines.first())
                .and_then(Value::as_str),
            Some("密度和使用体验优先")
        );
        assert_eq!(to_string(&value), input);
    }

    #[test]
    fn rejects_trailing_input() {
        assert!(parse(r#"{"a":1} extra"#).is_err());
    }
}
