//! COPY-02: a single UI string must not mix CJK and Latin scripts.
//!
//! This is the machine-checkable subset of "one interface language per surface":
//! product names, code identifiers and data are naturally Latin, so the check
//! only catches strings that mix scripts in the same label. Surface-wide
//! language consistency remains a review checkpoint.

use super::{Hit, SourceFile, Token, lexer::Kind};

pub const CHECK: &str = "design-lint/copy-mix";
pub const RULE: &str = "COPY-02";

pub fn check(source: &SourceFile, tokens: &[Token], mask: &[bool], hits: &mut Vec<Hit>) {
    for (index, token) in tokens.iter().enumerate() {
        if mask[index] || token.kind != Kind::String {
            continue;
        }
        let has_cjk = token.text.chars().any(is_cjk);
        let has_latin = token
            .text
            .chars()
            .any(|character| character.is_ascii_alphabetic());
        if !(has_cjk && has_latin) {
            continue;
        }
        hits.push(Hit {
            check: CHECK,
            rule: RULE,
            path: source.path.clone(),
            line: token.line,
            column: token.column,
            message: "UI string mixes CJK and Latin scripts".to_owned(),
            help: "choose one interface language; keep product names and code identifiers in their original form"
                .to_owned(),
            severity: "warning",
            line_text: source.line_text(token.line).to_owned(),
        });
    }
}

fn is_cjk(character: char) -> bool {
    matches!(
        character as u32,
        0x3000..=0x303f | 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::lint::{lex, test_module_mask};

    #[test]
    fn flags_only_mixed_strings() {
        let source = SourceFile::new(
            "x.rs",
            r#"
            let a = "给 Agent 发消息";
            let b = "给用户发消息";
            let c = "Open Project";
            "#,
        );
        let tokens = lex(&source.text);
        let mask = test_module_mask(&tokens);
        let mut hits = Vec::new();
        check(&source, &tokens, &mask, &mut hits);
        assert_eq!(hits.len(), 1, "{hits:?}");
    }

    #[test]
    fn ignores_test_modules() {
        let source = SourceFile::new(
            "x.rs",
            "fn a() {}\n#[cfg(test)]\nmod tests { const A: &str = \"给 Agent 发消息\"; }",
        );
        let tokens = lex(&source.text);
        let mask = test_module_mask(&tokens);
        let mut hits = Vec::new();
        check(&source, &tokens, &mask, &mut hits);
        assert!(hits.is_empty(), "{hits:?}");
    }
}
