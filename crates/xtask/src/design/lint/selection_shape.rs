//! STA-07: a selected row expresses selection through its own surface.
//!
//! The lexical check catches the known regression shape: a `when(selected, …)`
//! branch that adds a left border/bar. Other selection shapes (outline, icon,
//! surface fill) still belong to the review and the visual evidence.

use super::{Hit, SourceFile, Token, lexer};

pub const CHECK: &str = "design-lint/selection-shape";
pub const RULE: &str = "STA-07";

pub fn check(source: &SourceFile, tokens: &[Token], mask: &[bool], hits: &mut Vec<Hit>) {
    let mut index = 0;
    while index + 2 < tokens.len() {
        if mask[index]
            || !tokens[index].is_ident("when")
            || !tokens[index + 1].is_punct('(')
            || !tokens[index + 2].is_ident("selected")
        {
            index += 1;
            continue;
        }
        let Some(close) = lexer::matching(tokens, index + 1, '(', ')') else {
            index += 1;
            continue;
        };
        for position in index + 2..close {
            let token = &tokens[position];
            if mask[position] || token.kind != lexer::Kind::Ident {
                continue;
            }
            if !(token.text.starts_with("border_l_")
                || token.text == "border_l"
                || token.text == "border_left")
            {
                continue;
            }
            hits.push(Hit {
                check: CHECK,
                rule: RULE,
                path: source.path.clone(),
                line: token.line,
                column: token.column,
                message: "a selected row uses a left border or bar as its selection mark"
                    .to_owned(),
                help:
                    "express selection through the row surface itself; drop the left bar (STA-07)"
                        .to_owned(),
                severity: "warning",
                line_text: source.line_text(token.line).to_owned(),
            });
        }
        index = close + 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::lint::{lex, test_module_mask};

    #[test]
    fn catches_a_left_border_in_the_selected_branch() {
        let source = SourceFile::new(
            "navigation.rs",
            ".when(selected, |item| {\n    item.bg(selection).border_l_2()\n})",
        );
        let tokens = lex(&source.text);
        let mask = test_module_mask(&tokens);
        let mut hits = Vec::new();
        check(&source, &tokens, &mask, &mut hits);
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].rule, RULE);
    }

    #[test]
    fn allows_selection_through_the_row_surface() {
        let source = SourceFile::new(
            "navigation.rs",
            ".when(selected, |item| {\n    item.bg(selection).text_color(foreground)\n})",
        );
        let tokens = lex(&source.text);
        let mask = test_module_mask(&tokens);
        let mut hits = Vec::new();
        check(&source, &tokens, &mask, &mut hits);
        assert!(hits.is_empty(), "{hits:?}");
    }
}
