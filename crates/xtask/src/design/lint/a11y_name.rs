//! A11Y-01: every icon-only control needs an accessible name.
//!
//! The check is expression-level: a `.icon(...)` call must be accompanied by
//! `.aria_label(...)` or `.label(...)` in the same statement. A tooltip is a
//! description, not a name. That is a heuristic, but it catches the common
//! defect without compiling.

use super::{Hit, SourceFile, Token};

pub const CHECK: &str = "design-lint/a11y-name";
pub const RULE: &str = "A11Y-01";

pub fn check(source: &SourceFile, tokens: &[Token], mask: &[bool], hits: &mut Vec<Hit>) {
    for (index, token) in tokens.iter().enumerate() {
        if mask[index] || !token.is_ident("icon") {
            continue;
        }
        if !tokens
            .get(index.wrapping_sub(1))
            .is_some_and(|previous| previous.is_punct('.'))
            || !tokens.get(index + 1).is_some_and(|next| next.is_punct('('))
        {
            continue;
        }
        let (start, end) = statement_span(tokens, index);
        let named = tokens[start..end]
            .iter()
            .enumerate()
            .any(|(offset, token)| {
                let absolute = start + offset;
                matches!(token.text.as_str(), "aria_label" | "label")
                    && tokens
                        .get(absolute + 1)
                        .is_some_and(|next| next.is_punct('('))
            });
        if named {
            continue;
        }
        hits.push(Hit {
            check: CHECK,
            rule: RULE,
            path: source.path.clone(),
            line: token.line,
            column: token.column,
            message: "icon button has no accessible name".to_owned(),
            help: "add .aria_label(\"...\") or .label(\"...\") to the control; a tooltip alone is not a name"
                .to_owned(),
            severity: "error",
            line_text: source.line_text(token.line).to_owned(),
        });
    }
}

fn statement_span(tokens: &[Token], index: usize) -> (usize, usize) {
    let start = (0..index)
        .rev()
        .find(|&position| {
            tokens[position].is_punct(';')
                || tokens[position].is_punct('{')
                || tokens[position].is_punct('}')
        })
        .map_or(0, |position| position + 1);
    let mut depth = 0usize;
    let mut end = tokens.len();
    for (position, token) in tokens.iter().enumerate().skip(index) {
        match token.text.as_str() {
            "(" | "[" => depth += 1,
            ")" | "]" => depth = depth.saturating_sub(1),
            ";" | "{" | "}" if depth == 0 => {
                end = position;
                break;
            }
            _ => {}
        }
    }
    (start, end)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::lint::{lex, test_module_mask};

    #[test]
    fn requires_a_name_on_the_same_statement() {
        let source = SourceFile::new(
            "x.rs",
            r#"
            Button::new("a").icon(icon);
            Button::new("b").icon(icon).aria_label("Close");
            Button::new("c").icon(icon).label("Close");
            "#,
        );
        let tokens = lex(&source.text);
        let mask = test_module_mask(&tokens);
        let mut hits = Vec::new();
        check(&source, &tokens, &mask, &mut hits);
        assert_eq!(hits.len(), 1, "{hits:?}");
    }
}
