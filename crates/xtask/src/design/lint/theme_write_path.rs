//! TOK-03: theme writes go through `Theme::update`, never `Theme::global_mut`.

use super::{Hit, SourceFile, Token};

pub const CHECK: &str = "design-lint/theme-write-path";
pub const RULE: &str = "TOK-03";

pub fn check(source: &SourceFile, tokens: &[Token], mask: &[bool], hits: &mut Vec<Hit>) {
    for index in 0..tokens.len() {
        if mask[index] || !tokens[index].is_ident("Theme") {
            continue;
        }
        let writes_global_mut = tokens
            .get(index + 1)
            .is_some_and(|token| token.is_punct(':'))
            && tokens
                .get(index + 2)
                .is_some_and(|token| token.is_punct(':'))
            && tokens
                .get(index + 3)
                .is_some_and(|token| token.is_ident("global_mut"));
        if writes_global_mut {
            hits.push(Hit {
                check: CHECK,
                rule: RULE,
                path: source.path.clone(),
                line: tokens[index].line,
                column: tokens[index].column,
                message: "Theme::global_mut bypasses the single theme write path".to_owned(),
                help: "use Theme::update and write through the Metis semantic tokens".to_owned(),
                severity: "error",
                line_text: source.line_text(tokens[index].line).to_owned(),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::lint::{lex, test_module_mask};

    #[test]
    fn catches_global_mut_only() {
        let source = SourceFile::new(
            "x.rs",
            "let a = Theme::global(cx); Theme::global_mut(cx).mode = mode;",
        );
        let tokens = lex(&source.text);
        let mask = test_module_mask(&tokens);
        let mut hits = Vec::new();
        check(&source, &tokens, &mask, &mut hits);
        assert_eq!(hits.len(), 1, "{hits:?}");
    }
}
