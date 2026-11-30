//! LAY-01: one vertical scroll owner per semantic region.
//!
//! The scan is function-level: a function with more than one
//! `overflow_y_scroll()` call is a nested-scroll smell. Nested closures and
//! helper functions are separate bodies, so legitimate separate regions can
//! still live in the same file.

use super::{Hit, SourceFile, Token, lexer};

pub const CHECK: &str = "design-lint/scroll-owner";
pub const RULE: &str = "LAY-01";

pub fn check(source: &SourceFile, tokens: &[Token], mask: &[bool], hits: &mut Vec<Hit>) {
    let mut index = 0;
    while index < tokens.len() {
        if mask[index] || !tokens[index].is_ident("fn") {
            index += 1;
            continue;
        }
        let name = tokens
            .get(index + 1)
            .filter(|token| token.kind == super::lexer::Kind::Ident)
            .map_or("?", |token| token.text.as_str());
        let mut open = None;
        for (position, token) in tokens.iter().enumerate().skip(index + 1) {
            if token.is_punct(';') || token.is_punct('}') {
                break;
            }
            if token.is_punct('{') {
                open = Some(position);
                break;
            }
        }
        let Some(open) = open else {
            index += 1;
            continue;
        };
        let Some(close) = lexer::matching(tokens, open, '{', '}') else {
            index += 1;
            continue;
        };
        let scrolls: Vec<usize> = (open + 1..close)
            .filter(|&position| {
                !mask[position]
                    && tokens[position].is_ident("overflow_y_scroll")
                    && tokens
                        .get(position + 1)
                        .is_some_and(|next| next.is_punct('('))
            })
            .collect();
        if scrolls.len() > 1 {
            for &position in &scrolls {
                let token = &tokens[position];
                hits.push(Hit {
                    check: CHECK,
                    rule: RULE,
                    path: source.path.clone(),
                    line: token.line,
                    column: token.column,
                    message: format!(
                        "fn {name} has {} vertical scroll owners",
                        scrolls.len()
                    ),
                    help: "keep one overflow_y_scroll per semantic region; move the other content into its own surface"
                        .to_owned(),
                    severity: "error",
                    line_text: source.line_text(token.line).to_owned(),
                });
            }
        }
        index = close + 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::lint::{lex, test_module_mask};

    #[test]
    fn counts_per_function() {
        let source = SourceFile::new(
            "x.rs",
            r"
            fn one() { div().overflow_y_scroll(); }
            fn two() { div().overflow_y_scroll(); div().overflow_y_scroll(); }
            ",
        );
        let tokens = lex(&source.text);
        let mask = test_module_mask(&tokens);
        let mut hits = Vec::new();
        check(&source, &tokens, &mask, &mut hits);
        assert_eq!(hits.len(), 2, "{hits:?}");
        assert!(hits.iter().all(|hit| hit.message.contains("fn two")));
    }
}
