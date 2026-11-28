//! TOK-01: application code must not contain raw colors.
//!
//! `theme.rs` is the token source and is skipped by the scanner. The lexer drops
//! comments and string literals, so a documented color is not a hit.

use super::{Hit, SourceFile, Token};

pub const CHECK: &str = "design-lint/raw-color";
pub const RULE: &str = "TOK-01";

pub fn check(source: &SourceFile, tokens: &[Token], mask: &[bool], hits: &mut Vec<Hit>) {
    for (index, token) in tokens.iter().enumerate() {
        if mask[index] {
            continue;
        }
        if token.kind == super::lexer::Kind::Ident
            && matches!(token.text.as_str(), "rgb" | "rgba" | "hsl" | "hsla")
            && tokens.get(index + 1).is_some_and(|next| next.is_punct('('))
        {
            push(source, token, format!("raw {}() color", token.text), hits);
        }
        if token.kind == super::lexer::Kind::Number && is_hex_color(&token.text) {
            push(
                source,
                token,
                format!("raw color literal {}", token.text),
                hits,
            );
        }
    }
}

fn is_hex_color(text: &str) -> bool {
    let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) else {
        return false;
    };
    let digits: String = hex
        .chars()
        .take_while(|character| character.is_ascii_hexdigit() || *character == '_')
        .filter(|character| *character != '_')
        .collect();
    matches!(digits.len(), 6 | 8)
}

fn push(source: &SourceFile, token: &Token, message: String, hits: &mut Vec<Hit>) {
    hits.push(Hit {
        check: CHECK,
        rule: RULE,
        path: source.path.clone(),
        line: token.line,
        column: token.column,
        message,
        help: "read tokens.metis.* or tokens.projected.*; theme.rs is the only color writer"
            .to_owned(),
        severity: "error",
        line_text: source.line_text(token.line).to_owned(),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::lint::lex;

    #[test]
    fn catches_raw_colors_but_not_comments() {
        let source = SourceFile::new("x.rs", "// rgb(0xffffff)\nlet a = rgb(0x123456);");
        let tokens = lex(&source.text);
        let mask = crate::design::lint::test_module_mask(&tokens);
        let mut hits = Vec::new();
        check(&source, &tokens, &mask, &mut hits);
        assert_eq!(hits.len(), 2, "{hits:?}");
        assert!(hits.iter().all(|hit| hit.rule == RULE));
    }

    #[test]
    fn hex_color_widths() {
        assert!(is_hex_color("0x00f7_f8f9"));
        assert!(is_hex_color("0x123456"));
        assert!(is_hex_color("0xff0000u32"));
        assert!(!is_hex_color("0x12345"));
        assert!(!is_hex_color("0x123456789"));
    }
}
