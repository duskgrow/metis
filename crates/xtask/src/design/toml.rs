//! Minimal TOML reader for the design rule files.
//!
//! `xtask` is deliberately dependency-free (ADR-0002), so this covers only the
//! shapes the design catalog uses: comments, `[table]` / `[[array]]` headers,
//! quoted header segments, strings, integers, booleans and (multi-line) arrays
//! of those. Inline tables and dates are intentionally unsupported; the loader
//! fails loudly instead of guessing.

use std::fmt::Write as _;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    String(String),
    Integer(i64),
    Bool(bool),
    Array(Vec<Value>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Table {
    pub path: Vec<String>,
    pub entries: Vec<(String, Value)>,
}

impl Table {
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.entries
            .iter()
            .find_map(|(name, value)| (name == key).then_some(value))
    }

    pub fn string(&self, key: &str) -> Option<&str> {
        match self.get(key) {
            Some(Value::String(value)) => Some(value),
            _ => None,
        }
    }

    pub fn integer(&self, key: &str) -> Option<i64> {
        match self.get(key) {
            Some(Value::Integer(value)) => Some(*value),
            _ => None,
        }
    }

    pub fn strings(&self, key: &str) -> Option<Vec<String>> {
        let Value::Array(values) = self.get(key)? else {
            return None;
        };
        values
            .iter()
            .map(|value| match value {
                Value::String(value) => Some(value.clone()),
                _ => None,
            })
            .collect()
    }

    /// The last header segment, e.g. `rule` for `[[rule]]` or `meta` for `[meta]`.
    pub fn name(&self) -> Option<&str> {
        self.path.last().map(String::as_str)
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Document {
    pub tables: Vec<Table>,
}

impl Document {
    pub fn tables_named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Table> + 'a {
        self.tables
            .iter()
            .filter(move |table| table.name() == Some(name))
    }

    pub fn table(&self, name: &str) -> Option<&Table> {
        self.tables
            .iter()
            .find(|table| table.path.len() == 1 && table.name() == Some(name))
    }
}

pub fn parse(input: &str) -> Result<Document, String> {
    let mut tables = Vec::new();
    let mut current: Option<Table> = None;
    let mut lines = input.lines().enumerate();
    while let Some((index, raw)) = lines.next() {
        let line_number = index + 1;
        let line = strip_comment(raw);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with("[[") {
            push_current(&mut tables, current.take());
            let end = trimmed
                .find("]]")
                .ok_or_else(|| format!("line {line_number}: unterminated [[ header"))?;
            let path = parse_header_path(&trimmed[2..end], line_number)?;
            current = Some(Table {
                path,
                entries: Vec::new(),
            });
        } else if trimmed.starts_with('[') {
            push_current(&mut tables, current.take());
            let end = trimmed
                .find(']')
                .ok_or_else(|| format!("line {line_number}: unterminated [ header"))?;
            let path = parse_header_path(&trimmed[1..end], line_number)?;
            current = Some(Table {
                path,
                entries: Vec::new(),
            });
        } else {
            let table = current
                .as_mut()
                .ok_or_else(|| format!("line {line_number}: key outside a table"))?;
            let (key, value_text) = split_key_value(trimmed, line_number)?;
            let mut value_text = value_text.trim().to_owned();
            while !value_complete(&value_text) {
                let Some((more_index, more)) = lines.next() else {
                    return Err(format!(
                        "line {line_number}: value for {key:?} is not complete"
                    ));
                };
                value_text.push('\n');
                value_text.push_str(strip_comment(more).trim());
                let _ = more_index;
            }
            let value = parse_value(&value_text, line_number)?;
            table.entries.push((key, value));
        }
    }
    push_current(&mut tables, current.take());
    Ok(Document { tables })
}

fn push_current(tables: &mut Vec<Table>, current: Option<Table>) {
    if let Some(table) = current {
        tables.push(table);
    }
}

fn parse_header_path(text: &str, line: usize) -> Result<Vec<String>, String> {
    let mut segments = Vec::new();
    for segment in split_outside_quotes(text, '.') {
        let segment = segment.trim();
        if segment.is_empty() {
            return Err(format!("line {line}: empty header segment"));
        }
        segments.push(parse_key(segment).map_err(|error| format!("line {line}: {error}"))?);
    }
    if segments.is_empty() {
        return Err(format!("line {line}: empty header"));
    }
    Ok(segments)
}

fn split_key_value(line: &str, line_number: usize) -> Result<(String, &str), String> {
    let mut in_string = false;
    let mut escaped = false;
    for (index, character) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match character {
            '\\' if in_string => escaped = true,
            '"' => in_string = !in_string,
            '=' if !in_string => {
                let key = parse_key(line[..index].trim())
                    .map_err(|error| format!("line {line_number}: {error}"))?;
                return Ok((key, &line[index + 1..]));
            }
            _ => {}
        }
    }
    Err(format!("line {line_number}: expected key = value"))
}

fn parse_key(text: &str) -> Result<String, String> {
    if let Some(inner) = text.strip_prefix('"') {
        let Some(inner) = inner.strip_suffix('"') else {
            return Err(format!("unterminated quoted key {text:?}"));
        };
        return unescape(inner);
    }
    if text.is_empty()
        || !text.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '_' || character == '-'
        })
    {
        return Err(format!("invalid key {text:?}"));
    }
    Ok(text.to_owned())
}

fn parse_value(text: &str, line: usize) -> Result<Value, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(format!("line {line}: empty value"));
    }
    if text.starts_with('"') {
        return parse_string(text).map(Value::String);
    }
    if text.starts_with('[') {
        return parse_array(text, line);
    }
    match text {
        "true" => return Ok(Value::Bool(true)),
        "false" => return Ok(Value::Bool(false)),
        _ => {}
    }
    text.parse::<i64>()
        .map(Value::Integer)
        .map_err(|_| format!("line {line}: unsupported value {text:?}"))
}

fn parse_string(text: &str) -> Result<String, String> {
    if !text.ends_with('"') || text.len() < 2 {
        return Err(format!("unterminated string {text:?}"));
    }
    unescape(&text[1..text.len() - 1])
}

fn parse_array(text: &str, line: usize) -> Result<Value, String> {
    let inner = text
        .strip_prefix('[')
        .and_then(|text| text.strip_suffix(']'))
        .ok_or_else(|| format!("line {line}: unterminated array"))?;
    let mut values = Vec::new();
    for item in split_outside_quotes(inner, ',') {
        let item = item.trim();
        if item.is_empty() {
            continue;
        }
        values.push(parse_value(item, line)?);
    }
    Ok(Value::Array(values))
}

fn unescape(text: &str) -> Result<String, String> {
    let mut output = String::new();
    let mut chars = text.chars();
    while let Some(character) = chars.next() {
        if character != '\\' {
            output.push(character);
            continue;
        }
        let Some(escape) = chars.next() else {
            return Err("trailing backslash in string".to_owned());
        };
        match escape {
            '"' => output.push('"'),
            '\\' => output.push('\\'),
            'n' => output.push('\n'),
            'r' => output.push('\r'),
            't' => output.push('\t'),
            other => {
                write!(output, "\\{other}").expect("write an unsupported escape");
            }
        }
    }
    Ok(output)
}

fn value_complete(text: &str) -> bool {
    let mut in_string = false;
    let mut escaped = false;
    let mut depth = 0usize;
    for character in text.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        match character {
            '\\' if in_string => escaped = true,
            '"' => in_string = !in_string,
            '[' if !in_string => depth += 1,
            ']' if !in_string => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    !in_string && depth == 0
}

fn strip_comment(line: &str) -> &str {
    let mut in_string = false;
    let mut escaped = false;
    for (index, character) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match character {
            '\\' if in_string => escaped = true,
            '"' => in_string = !in_string,
            '#' if !in_string => return &line[..index],
            _ => {}
        }
    }
    line
}

fn split_outside_quotes(text: &str, separator: char) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut in_string = false;
    let mut escaped = false;
    for (index, character) in text.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match character {
            '\\' if in_string => escaped = true,
            '"' => in_string = !in_string,
            character if character == separator && !in_string => {
                parts.push(&text[start..index]);
                start = index + character.len_utf8();
            }
            _ => {}
        }
    }
    parts.push(&text[start..]);
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_catalog_shapes() {
        let document = parse(
            r#"
            [meta]
            schema = 1
            max_rules = 40

            [[rule]]
            id = "TOK-01"
            title = "no raw color"
            layer = "lint"
            source = "a#b; c"

            [[rule]]
            id = "LAY-02"
            sections = [
              "one",
              "two",
            ]
            "#,
        )
        .expect("parse");
        assert_eq!(
            document.table("meta").and_then(|t| t.integer("schema")),
            Some(1)
        );
        let rules: Vec<_> = document.tables_named("rule").collect();
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].string("title"), Some("no raw color"));
        assert_eq!(rules[0].string("source"), Some("a#b; c"));
        assert_eq!(
            rules[1].strings("sections"),
            Some(vec!["one".to_owned(), "two".to_owned()])
        );
    }

    #[test]
    fn reads_quoted_header_keys() {
        let document = parse(
            r#"
            [checks."design-lint/raw-color"]
            kind = "lint"
            impl = "crates/xtask/src/design/lint/raw_color.rs"
            "#,
        )
        .expect("parse");
        let table = &document.tables[0];
        assert_eq!(table.path, ["checks", "design-lint/raw-color"]);
        assert_eq!(table.string("kind"), Some("lint"));
    }

    #[test]
    fn rejects_unsupported_values() {
        assert!(parse("[meta]\nvalue = nope\n").is_err());
        assert!(parse("outside = 1\n").is_err());
    }
}
