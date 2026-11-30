//! A small Rust lexer for design lints.
//!
//! This is intentionally a lexer, not a parser: the lints only need identifiers,
//! punctuation, numeric literals and string literals with line numbers. Comments
//! are dropped and `#[cfg(test)]` modules are marked so rules can ignore fixtures.

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Ident,
    Number,
    String,
    Punct,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Token {
    pub kind: Kind,
    pub text: String,
    pub line: usize,
    pub column: usize,
}

impl Token {
    pub fn is_ident(&self, expected: &str) -> bool {
        self.kind == Kind::Ident && self.text == expected
    }

    pub fn is_punct(&self, expected: char) -> bool {
        self.kind == Kind::Punct && self.text == expected.to_string()
    }
}

pub struct SourceFile {
    pub path: String,
    pub text: String,
    pub lines: Vec<String>,
}

impl SourceFile {
    pub fn new(path: impl Into<String>, text: impl Into<String>) -> Self {
        let text = text.into();
        let lines = text.lines().map(str::to_owned).collect();
        Self {
            path: path.into(),
            text,
            lines,
        }
    }

    pub fn line_text(&self, line: usize) -> &str {
        self.lines
            .get(line.saturating_sub(1))
            .map_or("", String::as_str)
    }
}

pub fn lex(text: &str) -> Vec<Token> {
    let mut lexer = Lexer {
        chars: text.chars().collect(),
        position: 0,
        line: 1,
        column: 1,
    };
    let mut tokens = Vec::new();
    while let Some(character) = lexer.bump() {
        match character {
            character if character.is_whitespace() => {}
            '/' if lexer.peek(0) == Some('/') => {
                while lexer.peek(0).is_some_and(|next| next != '\n') {
                    lexer.bump();
                }
            }
            '/' if lexer.peek(0) == Some('*') => {
                lexer.bump();
                let mut depth = 1usize;
                while depth > 0 {
                    match lexer.bump() {
                        Some('/') if lexer.peek(0) == Some('*') => {
                            lexer.bump();
                            depth += 1;
                        }
                        Some('*') if lexer.peek(0) == Some('/') => {
                            lexer.bump();
                            depth -= 1;
                        }
                        Some(_) => {}
                        None => break,
                    }
                }
            }
            'r' if raw_string_start(&lexer, false) => {
                tokens.push(lexer.raw_string(false));
            }
            'b' if raw_string_start(&lexer, true) => {
                tokens.push(lexer.raw_string(true));
            }
            'b' if lexer.peek(0) == Some('"') => {
                lexer.bump();
                tokens.push(lexer.quoted_string());
            }
            'b' if lexer.peek(0) == Some('\'') => {
                lexer.bump();
                if let Some(token) = lexer.char_literal() {
                    tokens.push(token);
                }
            }
            '"' => tokens.push(lexer.quoted_string()),
            '\'' => {
                if let Some(token) = lexer.char_literal() {
                    tokens.push(token);
                }
            }
            character if character.is_ascii_alphabetic() || character == '_' => {
                let mut text = String::from(character);
                while lexer
                    .peek(0)
                    .is_some_and(|next| next.is_ascii_alphanumeric() || next == '_')
                {
                    text.push(lexer.bump().expect("peeked character"));
                }
                tokens.push(Token {
                    kind: Kind::Ident,
                    text,
                    line: lexer.line,
                    column: lexer.column,
                });
            }
            character if character.is_ascii_digit() => {
                let mut text = String::from(character);
                while lexer
                    .peek(0)
                    .is_some_and(|next| next.is_ascii_alphanumeric() || next == '_' || next == '.')
                {
                    text.push(lexer.bump().expect("peeked character"));
                }
                tokens.push(Token {
                    kind: Kind::Number,
                    text,
                    line: lexer.line,
                    column: lexer.column,
                });
            }
            character => tokens.push(Token {
                kind: Kind::Punct,
                text: character.to_string(),
                line: lexer.line,
                column: lexer.column,
            }),
        }
    }
    tokens
}

struct Lexer {
    chars: Vec<char>,
    position: usize,
    line: usize,
    column: usize,
}

impl Lexer {
    fn peek(&self, offset: usize) -> Option<char> {
        self.chars.get(self.position + offset).copied()
    }

    fn bump(&mut self) -> Option<char> {
        let character = self.peek(0)?;
        self.position += 1;
        if character == '\n' {
            self.line += 1;
            self.column = 1;
        } else {
            self.column += 1;
        }
        Some(character)
    }

    fn quoted_string(&mut self) -> Token {
        let line = self.line;
        let column = self.column;
        let mut text = String::new();
        while let Some(character) = self.bump() {
            match character {
                '"' => break,
                '\\' => {
                    text.push(character);
                    if let Some(escaped) = self.bump() {
                        text.push(escaped);
                    }
                }
                character => text.push(character),
            }
        }
        Token {
            kind: Kind::String,
            text,
            line,
            column,
        }
    }

    fn raw_string(&mut self, byte_prefix: bool) -> Token {
        let line = self.line;
        let column = self.column;
        if byte_prefix {
            self.bump();
        }
        let mut hashes = 0usize;
        while self.peek(0) == Some('#') {
            self.bump();
            hashes += 1;
        }
        self.bump();
        let mut text = String::new();
        while let Some(character) = self.bump() {
            if character == '"' {
                let mut matched = true;
                for offset in 0..hashes {
                    if self.peek(offset) != Some('#') {
                        matched = false;
                        break;
                    }
                }
                if matched {
                    for _ in 0..hashes {
                        self.bump();
                    }
                    break;
                }
            }
            text.push(character);
        }
        Token {
            kind: Kind::String,
            text,
            line,
            column,
        }
    }

    fn char_literal(&mut self) -> Option<Token> {
        let line = self.line;
        let column = self.column;
        let start = self.position;
        if self.peek(0) == Some('\\') {
            self.bump();
            self.bump();
            if self.peek(0) == Some('\'') {
                self.bump();
                return Some(Token {
                    kind: Kind::String,
                    text: self.chars[start..self.position - 1].iter().collect(),
                    line,
                    column,
                });
            }
            return None;
        }
        let character = self.peek(0)?;
        if character == '\'' {
            return None;
        }
        self.bump();
        if self.peek(0) == Some('\'') {
            self.bump();
            return Some(Token {
                kind: Kind::String,
                text: character.to_string(),
                line,
                column,
            });
        }
        None
    }
}

fn raw_string_start(lexer: &Lexer, byte_prefix: bool) -> bool {
    // The prefix (`r` or `b`) was already consumed by the caller.
    let mut offset = 0;
    if byte_prefix {
        if lexer.peek(0) != Some('r') {
            return false;
        }
        offset = 1;
    }
    while lexer.peek(offset) == Some('#') {
        offset += 1;
    }
    lexer.peek(offset) == Some('"')
}

/// Token ranges occupied by `#[cfg(test)]` modules, including the attribute.
/// Strings and layout calls inside them are fixtures, not product decisions.
pub fn test_module_mask(tokens: &[Token]) -> Vec<bool> {
    let mut mask = vec![false; tokens.len()];
    let mut index = 0;
    while index < tokens.len() {
        if !(tokens[index].is_punct('#') && tokens.get(index + 1).is_some_and(|t| t.is_punct('[')))
        {
            index += 1;
            continue;
        }
        let Some(attribute_end) = matching(tokens, index + 1, '[', ']') else {
            index += 1;
            continue;
        };
        let attribute = &tokens[index + 2..attribute_end];
        let is_cfg_test = attribute.iter().any(|token| token.is_ident("cfg"))
            && attribute.iter().any(|token| token.is_ident("test"));
        if !is_cfg_test {
            index += 1;
            continue;
        }
        let mut cursor = attribute_end + 1;
        while cursor < tokens.len() && tokens[cursor].is_punct('#') {
            let Some(next) = tokens
                .get(cursor + 1)
                .filter(|token| token.is_punct('['))
                .and_then(|_| matching(tokens, cursor + 1, '[', ']'))
            else {
                break;
            };
            cursor = next + 1;
        }
        if tokens
            .get(cursor)
            .is_some_and(|token| token.is_ident("pub"))
        {
            cursor += 1;
            if tokens.get(cursor).is_some_and(|token| token.is_punct('('))
                && let Some(end) = matching(tokens, cursor, '(', ')')
            {
                cursor = end + 1;
            }
        }
        if !tokens
            .get(cursor)
            .is_some_and(|token| token.is_ident("mod"))
        {
            index += 1;
            continue;
        }
        // A bracketless `mod tests;` has no body in this file; do not mask the
        // next product block that happens to start with a brace.
        let mut open = cursor + 1;
        if tokens
            .get(open)
            .is_some_and(|token| token.kind == Kind::Ident)
        {
            open += 1;
        }
        if !tokens.get(open).is_some_and(|token| token.is_punct('{')) {
            index += 1;
            continue;
        }
        let Some(close) = matching(tokens, open, '{', '}') else {
            index += 1;
            continue;
        };
        for slot in &mut mask[index..=close] {
            *slot = true;
        }
        index = close + 1;
    }
    mask
}

pub fn matching(tokens: &[Token], open: usize, opening: char, closing: char) -> Option<usize> {
    let mut depth = 0usize;
    for (index, token) in tokens.iter().enumerate().skip(open) {
        if token.is_punct(opening) {
            depth += 1;
        } else if token.is_punct(closing) {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return Some(index);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drops_comments_and_keeps_lines() {
        let tokens = lex("// rgb(0xffffff)\nlet x = 1; /* px(4.) */\nfoo");
        assert!(!tokens.iter().any(|token| token.text == "rgb"));
        assert!(tokens.iter().any(|token| token.text == "foo"));
        assert_eq!(
            tokens
                .iter()
                .find(|token| token.text == "foo")
                .map(|token| token.line),
            Some(3)
        );
    }

    #[test]
    fn reads_strings_and_raw_strings() {
        let tokens = lex("let a = \"给 Agent 发消息\"; let b = r#\"raw \"quoted\"\"#;");
        let strings: Vec<_> = tokens
            .iter()
            .filter(|token| token.kind == Kind::String)
            .map(|token| token.text.as_str())
            .collect();
        assert_eq!(strings, ["给 Agent 发消息", "raw \"quoted\""]);
    }

    #[test]
    fn marks_cfg_test_modules() {
        let tokens = lex(r#"
            fn product() { px(4.); }
            #[cfg(test)]
            mod tests {
                fn fixture() { "给 Agent 发消息" }
            }
            "#);
        let mask = test_module_mask(&tokens);
        let product = tokens
            .iter()
            .position(|token| token.text == "product")
            .expect("product");
        assert!(!mask[product]);
        let fixture = tokens
            .iter()
            .position(|token| token.text == "fixture")
            .expect("fixture");
        assert!(mask[fixture]);
    }
}
