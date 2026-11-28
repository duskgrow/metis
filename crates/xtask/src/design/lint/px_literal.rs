//! TOK-02: layout sizes must come from semantic tokens.
//!
//! A "bare pixel" is a `px(...)` call whose argument starts with a numeric
//! literal (`px(12.)`, `px(0.)`). `px(SIDEBAR_WIDTH)` is a named constant and is
//! left to the tokenization pass; computed expressions are likewise out of scope
//! until the theme carries the full scale. `text_size(px(...))` is reported
//! separately because it is a typography decision, not a spacing one.

use super::{Hit, SourceFile, Token, lexer::Kind};

pub const CHECK: &str = "design-lint/px-literal";
pub const RULE: &str = "TOK-02";

pub fn check(source: &SourceFile, tokens: &[Token], mask: &[bool], hits: &mut Vec<Hit>) {
    for (index, token) in tokens.iter().enumerate() {
        if mask[index] || !token.is_ident("px") {
            continue;
        }
        if !tokens.get(index + 1).is_some_and(|next| next.is_punct('(')) {
            continue;
        }
        let mut argument_index = index + 2;
        let negative = tokens
            .get(argument_index)
            .is_some_and(|token| token.is_punct('-'));
        if negative {
            argument_index += 1;
        }
        let Some(argument) = tokens.get(argument_index) else {
            continue;
        };
        if argument.kind != Kind::Number
            || !argument
                .text
                .chars()
                .next()
                .is_some_and(|first| first.is_ascii_digit() || first == '.')
        {
            continue;
        }
        let literal = if negative {
            format!("-{}", argument.text)
        } else {
            argument.text.clone()
        };
        let text_size = index >= 2
            && tokens[index - 1].is_punct('(')
            && tokens[index - 2].is_ident("text_size");
        let (message, help) = if text_size {
            (
                format!("text_size(px({literal})) bypasses the typography scale"),
                "add a font-size token to ThemeTokens and read tokens.metis.*",
            )
        } else {
            (
                format!("bare pixel px({literal}) in layout"),
                "use a spacing/radius/density token, or a named layout constant",
            )
        };
        hits.push(Hit {
            check: CHECK,
            rule: RULE,
            path: source.path.clone(),
            line: token.line,
            column: token.column,
            message,
            help: help.to_owned(),
            severity: "warning",
            line_text: source.line_text(token.line).to_owned(),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::lint::{lex, test_module_mask};

    #[test]
    fn distinguishes_bare_literals_from_named_constants() {
        let source = SourceFile::new(
            "x.rs",
            "let a = px(12.); let b = px(SIDEBAR_WIDTH); let c = text_size(px(17.)); let d = px(-4.);",
        );
        let tokens = lex(&source.text);
        let mask = test_module_mask(&tokens);
        let mut hits = Vec::new();
        check(&source, &tokens, &mask, &mut hits);
        assert_eq!(hits.len(), 3, "{hits:?}");
        assert!(hits.iter().any(|hit| hit.message.contains("text_size")));
        assert!(hits.iter().any(|hit| hit.message.contains("-4")));
    }
}
