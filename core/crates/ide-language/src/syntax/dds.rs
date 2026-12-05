//! Outline extraction for DDS / OMG IDL (`.idl`).
//!
//! OpenIDEA ships no IDL grammar, and IDL is declaration-only, so a token
//! scanner with brace tracking gives the same symbols a grammar would without
//! the parse cost. Comments are blanked first, so offsets stay those of `text`.

use super::lines::LineIndex;
use crate::SymbolTag;
use ide_core::{Range, SymbolKind};

/// What a `{` opened, so the members inside it are read the right way.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Body {
    Module,
    Struct,
    Union,
    Enum,
    Interface,
    Exception,
    /// A braced region that is not a declaration body (`switch` bodies, …).
    Other,
}

struct Frame {
    body: Body,
    name: Option<String>,
    /// Brace depth right after this frame's `{`.
    depth: usize,
}

/// A declaration whose `{` or `;` has not been seen yet.
struct Pending {
    name: String,
    /// Byte offset of the name within its line.
    at: usize,
    len: usize,
    kind: SymbolKind,
    body: Body,
}

/// Tokens that introduce or decorate a declaration and are never a symbol name.
const KEYWORDS: &[&str] = &[
    "abstract", "any", "attribute", "boolean", "case", "char", "component", "connector", "const", "consumes",
    "context", "custom", "default", "double", "emulates", "enum", "event", "eventtype", "exception", "factory",
    "finder", "fixed", "float", "home", "in", "inout", "interface", "local", "long", "mirrorport", "module",
    "native", "object", "octet", "out", "port", "porttype", "primarykey", "private", "provides", "public",
    "publishes", "raises", "readonly", "sequence", "short", "string", "struct", "supports", "switch", "truncatable",
    "typedef", "union", "unsigned", "uses", "valuetype", "void", "wchar", "wstring",
];

fn is_keyword(token: &str) -> bool {
    KEYWORDS.contains(&token)
}

fn is_name(token: &str) -> bool {
    !is_keyword(token) && token.chars().next().is_some_and(|c| c.is_alphabetic() || c == '_')
}

#[derive(Clone)]
struct Tok<'a> {
    text: &'a str,
    /// Byte offset within the line.
    at: usize,
}

/// Identifiers (`::` included) and single punctuation characters.
fn tokenize(line: &str) -> Vec<Tok<'_>> {
    let bytes = line.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if c.is_ascii_alphanumeric() || c == b'_' {
            let start = i;
            while i < bytes.len() {
                if bytes[i] == b':' && bytes.get(i + 1) == Some(&b':') {
                    i += 2;
                } else if bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' {
                    i += 1;
                } else {
                    break;
                }
            }
            out.push(Tok { text: &line[start..i], at: start });
        } else {
            out.push(Tok { text: &line[i..i + 1], at: i });
            i += 1;
        }
    }
    out
}

/// `text` with every comment byte replaced by a space, newlines kept.
fn mask_comments(text: &str) -> String {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'/' && b.get(i + 1) == Some(&b'/') {
            while i < b.len() && b[i] != b'\n' {
                out.push(b' ');
                i += 1;
            }
        } else if b[i] == b'/' && b.get(i + 1) == Some(&b'*') {
            out.extend_from_slice(b"  ");
            i += 2;
            while i < b.len() && !(b[i] == b'*' && b.get(i + 1) == Some(&b'/')) {
                out.push(if b[i] == b'\n' { b'\n' } else { b' ' });
                i += 1;
            }
            if i < b.len() {
                out.extend_from_slice(b"  ");
                i += 2;
            }
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_owned())
}

/// The last name token before the first of `stops`.
fn last_name<'a>(toks: &[Tok<'a>], stops: &[&str]) -> Option<Tok<'a>> {
    let end = toks.iter().position(|t| stops.contains(&t.text)).unwrap_or(toks.len());
    toks[..end].iter().rev().find(|t| is_name(t.text)).cloned()
}

/// The first name token.
fn first_name<'a>(toks: &[Tok<'a>]) -> Option<Tok<'a>> {
    toks.iter().find(|t| is_name(t.text)).cloned()
}

/// A declaration at the start of a statement: its name, kind, and the body it
/// opens (`None` when the declaration ends at a `;` or `,`).
fn declaration<'a>(rest: &[Tok<'a>], frame: Body) -> Option<(Tok<'a>, SymbolKind, Option<Body>)> {
    // Modifiers that may precede the real keyword.
    let mut start = 0;
    while start < rest.len()
        && matches!(rest[start].text, "local" | "abstract" | "custom" | "truncatable" | "public" | "private")
    {
        start += 1;
    }
    let head = rest.get(start)?;
    let after = &rest[start + 1..];

    let (name, kind, body) = match head.text {
        "module" => (first_name(after)?, SymbolKind::Module, Some(Body::Module)),
        "struct" => (first_name(after)?, SymbolKind::Struct, Some(Body::Struct)),
        "union" => (first_name(after)?, SymbolKind::Struct, Some(Body::Union)),
        "enum" => (first_name(after)?, SymbolKind::Enum, Some(Body::Enum)),
        "interface" => (first_name(after)?, SymbolKind::Interface, Some(Body::Interface)),
        "exception" => (first_name(after)?, SymbolKind::Struct, Some(Body::Exception)),
        "valuetype" | "eventtype" | "component" => (first_name(after)?, SymbolKind::Class, Some(Body::Struct)),
        "native" => (first_name(after)?, SymbolKind::TypeAlias, None),
        "factory" => (first_name(after)?, SymbolKind::Method, None),
        "typedef" => (last_name(after, &[";", "=", "["])?, SymbolKind::TypeAlias, None),
        "const" => (last_name(after, &["=", ";", "["])?, SymbolKind::Constant, None),
        "attribute" => (last_name(after, &[";", "["])?, SymbolKind::Property, None),
        "readonly" => {
            let attr = after.iter().position(|t| t.text == "attribute")?;
            (last_name(&after[attr + 1..], &[";", "["])?, SymbolKind::Property, None)
        }
        _ => match frame {
            Body::Enum => (first_name(rest)?, SymbolKind::EnumMember, None),
            Body::Interface => {
                let paren = rest.iter().position(|t| t.text == "(")?;
                (rest[..paren].iter().rev().find(|t| is_name(t.text))?.clone(), SymbolKind::Method, None)
            }
            Body::Struct | Body::Union | Body::Exception => {
                (last_name(rest, &[";", "[", "="])?, SymbolKind::Field, None)
            }
            Body::Module | Body::Other => return None,
        },
    };
    Some((name, kind, body))
}

pub(crate) fn tags(text: &str) -> Vec<SymbolTag> {
    let masked = mask_comments(text);
    let index = LineIndex::new(text);
    let mut out: Vec<SymbolTag> = Vec::new();
    let mut stack: Vec<Frame> = Vec::new();
    let mut pending: Option<Pending> = None;
    let mut depth = 0usize;

    let mut line_start = 0usize;
    for line in masked.split('\n') {
        let toks = tokenize(line);
        let mut at_statement = true;
        let mut i = 0;
        while i < toks.len() {
            let tok = &toks[i];
            match tok.text {
                "{" => {
                    depth += 1;
                    let frame = match pending.take() {
                        Some(p) => {
                            let container = stack.last().and_then(|f| f.name.as_deref());
                            out.push(SymbolTag {
                                name: p.name.clone(),
                                kind: p.kind,
                                container: container.map(str::to_owned),
                                range: Range::new(index.pos(line_start + p.at), index.pos(line_start + p.at + p.len)),
                                bases: Vec::new(),
                            });
                            Frame { body: p.body, name: Some(p.name), depth }
                        }
                        None => Frame { body: Body::Other, name: None, depth },
                    };
                    stack.push(frame);
                    at_statement = true;
                    i += 1;
                    continue;
                }
                "}" => {
                    depth = depth.saturating_sub(1);
                    while stack.last().is_some_and(|f| f.depth > depth) {
                        stack.pop();
                    }
                    pending = None;
                    at_statement = true;
                    i += 1;
                    continue;
                }
                ";" => {
                    if let Some(p) = pending.take() {
                        let container = stack.last().and_then(|f| f.name.as_deref());
                        out.push(SymbolTag {
                            name: p.name,
                            kind: p.kind,
                            container: container.map(str::to_owned),
                            range: Range::new(index.pos(line_start + p.at), index.pos(line_start + p.at + p.len)),
                            bases: Vec::new(),
                        });
                    }
                    at_statement = true;
                    i += 1;
                    continue;
                }
                "," => {
                    at_statement = true;
                    i += 1;
                    continue;
                }
                _ => {}
            }
            if !at_statement {
                i += 1;
                continue;
            }

            let frame = stack.last().map(|f| f.body).unwrap_or(Body::Other);
            let container = stack.last().and_then(|f| f.name.as_deref());

            // A union's `case` / `default` label only introduces the member after its `:`.
            if frame == Body::Union && (tok.text == "case" || tok.text == "default") {
                if let Some(colon) = toks[i..].iter().position(|t| t.text == ":") {
                    i += colon + 1;
                    continue;
                }
            }

            let rest = &toks[i..];
            let Some((name, kind, body)) = declaration(rest, frame) else {
                at_statement = false;
                i += 1;
                continue;
            };
            match body {
                None => {
                    out.push(SymbolTag {
                        name: name.text.to_owned(),
                        kind,
                        container: container.map(str::to_owned),
                        range: Range::new(
                            index.pos(line_start + name.at),
                            index.pos(line_start + name.at + name.text.len()),
                        ),
                        bases: Vec::new(),
                    });
                    // Stop before the `;`, `,` or `}` that ends it, so a comma
                    // starts the next member and a brace still closes its frame.
                    i += rest.iter().position(|t| matches!(t.text, ";" | "," | "}")).unwrap_or(rest.len());
                    at_statement = false;
                }
                Some(body) => {
                    pending = Some(Pending { name: name.text.to_owned(), at: name.at, len: name.text.len(), kind, body });
                    at_statement = false;
                    i += 1;
                }
            }
        }
        line_start += line.len() + 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(text: &str) -> Vec<(String, SymbolKind, Option<String>)> {
        tags(text).into_iter().map(|t| (t.name, t.kind, t.container)).collect()
    }

    #[test]
    fn reads_the_declarations_of_a_module() {
        let text = r#"
// a leading comment
module nav {
    struct Pose { long x; long y; };
    enum Mode { IDLE, RUNNING };
    interface Pilot {
        readonly attribute long speed;
        void go(in long target);
    };
    typedef sequence<long> Path;
    const long MAX = 10;
    union Choice switch (long) { case 1: long a; };
};
"#;
        assert_eq!(
            summary(text),
            vec![
                ("nav".to_owned(), SymbolKind::Module, None),
                ("Pose".to_owned(), SymbolKind::Struct, Some("nav".to_owned())),
                ("x".to_owned(), SymbolKind::Field, Some("Pose".to_owned())),
                ("y".to_owned(), SymbolKind::Field, Some("Pose".to_owned())),
                ("Mode".to_owned(), SymbolKind::Enum, Some("nav".to_owned())),
                ("IDLE".to_owned(), SymbolKind::EnumMember, Some("Mode".to_owned())),
                ("RUNNING".to_owned(), SymbolKind::EnumMember, Some("Mode".to_owned())),
                ("Pilot".to_owned(), SymbolKind::Interface, Some("nav".to_owned())),
                ("speed".to_owned(), SymbolKind::Property, Some("Pilot".to_owned())),
                ("go".to_owned(), SymbolKind::Method, Some("Pilot".to_owned())),
                ("Path".to_owned(), SymbolKind::TypeAlias, Some("nav".to_owned())),
                ("MAX".to_owned(), SymbolKind::Constant, Some("nav".to_owned())),
                ("Choice".to_owned(), SymbolKind::Struct, Some("nav".to_owned())),
                ("a".to_owned(), SymbolKind::Field, Some("Choice".to_owned())),
            ]
        );
    }

    #[test]
    fn block_comments_hide_declarations() {
        let text = "/* struct Hidden { long x; }; */\nstruct Shown { long y; };\n";
        assert_eq!(
            summary(text),
            vec![
                ("Shown".to_owned(), SymbolKind::Struct, None),
                ("y".to_owned(), SymbolKind::Field, Some("Shown".to_owned())),
            ]
        );
    }

    #[test]
    fn the_name_range_points_at_the_identifier() {
        let tags = tags("struct Pose { long x; };\n");
        assert_eq!(tags[0].range.start.line, 0);
        assert_eq!(tags[0].range.start.col, 7);
        assert_eq!(tags[0].range.end.col, 11);
    }
}
