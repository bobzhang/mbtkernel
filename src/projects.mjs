/**
 * Sample MoonBit projects (MoonBit v1.0 syntax) used for both CLI benchmarks
 * and the live browser demo.
 */

export const SMALL_PROJECT = {
  id: "hello",
  name: "Hello + Fib (2 packages)",
  description: "Minimal multi-package project: library package + executable entry point.",
  files: {
    "moon.mod": `name = "demo/hello"\nversion = "0.1.0"\n`,
    "moon.pkg": `\n`,
    "lib.mbt": `///|
pub fn fib(n : Int) -> Int {
  if n <= 1 {
    n
  } else {
    fib(n - 1) + fib(n - 2)
  }
}

///|
pub fn greet(who : String) -> String {
  "Hello, \\{who}! fib(25) = \\{fib(25)}"
}
`,
    "lib_test.mbt": `///|
test "fib sequence" {
  assert_eq(@hello.fib(0), 0)
  assert_eq(@hello.fib(1), 1)
  assert_eq(@hello.fib(10), 55)
  assert_eq(@hello.fib(20), 6765)
}
`,
    "cmd/main/moon.pkg": `import {\n  "demo/hello" @lib,\n}\n\npkgtype(kind: "executable")\n`,
    "cmd/main/main.mbt": `///|
fn main {
  println(@lib.greet("MoonBit on unkernel"))
}
`,
  },
};

export const MEDIUM_PROJECT = {
  id: "exprlang",
  name: "Mini Expression Compiler (6 packages)",
  description: "6-package MoonBit workspace: tokens, lexer, AST + constant folder, Pratt parser, closure evaluator, and CLI runner.",
  files: {
    "moon.mod": `name = "demo/exprlang"\nversion = "0.1.0"\n`,
    "token/moon.pkg": `\n`,
    "token/token.mbt": `///|
#derive(Eq, Debug)
pub(all) enum TokenKind {
  Int(Int)
  Ident(String)
  Plus
  Minus
  Star
  Slash
  Percent
  LParen
  RParen
  Comma
  Eq
  EqEq
  BangEq
  Lt
  Le
  Gt
  Ge
  Let
  In
  If
  Then
  Else
  Fn
  Arrow
  Semi
  Eof
}

///|
#derive(Eq, Debug)
pub(all) struct Span {
  start : Int
  end : Int
}

///|
#derive(Eq, Debug)
pub(all) struct Token {
  kind : TokenKind
  span : Span
}

///|
pub fn Token::new(kind : TokenKind, start : Int, end : Int) -> Token {
  { kind, span: { start, end } }
}

///|
pub fn keyword_or_ident(s : String) -> TokenKind {
  match s {
    "let" => Let
    "in" => In
    "if" => If
    "then" => Then
    "else" => Else
    "fn" => Fn
    _ => Ident(s)
  }
}

///|
pub fn precedence(kind : TokenKind) -> Int {
  match kind {
    EqEq | BangEq | Lt | Le | Gt | Ge => 10
    Plus | Minus => 20
    Star | Slash | Percent => 30
    _ => 0
  }
}
`,
    "lexer/moon.pkg": `import {\n  "demo/exprlang/token",\n}\n`,
    "lexer/lexer.mbt": `///|
#derive(Debug)
pub suberror LexError {
  UnexpectedChar(Char, Int)
}

///|
priv struct Lexer {
  chars : Array[Char]
  mut pos : Int
}

///|
fn Lexer::new(src : String) -> Lexer {
  { chars: src.to_array(), pos: 0 }
}

///|
fn Lexer::peek(self : Lexer) -> Char? {
  if self.pos < self.chars.length() {
    Some(self.chars[self.pos])
  } else {
    None
  }
}

///|
fn Lexer::peek_next(self : Lexer) -> Char? {
  if self.pos + 1 < self.chars.length() {
    Some(self.chars[self.pos + 1])
  } else {
    None
  }
}

///|
fn Lexer::advance(self : Lexer) -> Char? {
  match self.peek() {
    Some(c) => {
      self.pos += 1
      Some(c)
    }
    None => None
  }
}

///|
fn is_digit(c : Char) -> Bool {
  c >= '0' && c <= '9'
}

///|
fn is_ident_start(c : Char) -> Bool {
  (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_'
}

///|
fn is_ident_cont(c : Char) -> Bool {
  is_ident_start(c) || is_digit(c)
}

///|
fn Lexer::skip_ws(self : Lexer) -> Unit {
  while true {
    match self.peek() {
      Some(' ') | Some('\\t') | Some('\\n') | Some('\\r') => self.pos += 1
      Some('/') =>
        if self.peek_next() == Some('/') {
          while self.peek() is Some(c) && c != '\\n' {
            self.pos += 1
          }
        } else {
          break
        }
      _ => break
    }
  }
}

///|
fn Lexer::read_int(self : Lexer) -> Int {
  let mut acc = 0
  while self.peek() is Some(c) && is_digit(c) {
    acc = acc * 10 + (c.to_int() - '0'.to_int())
    self.pos += 1
  }
  acc
}

///|
fn Lexer::read_ident(self : Lexer) -> String {
  let buf = StringBuilder()
  while self.peek() is Some(c) && is_ident_cont(c) {
    buf.write_char(c)
    self.pos += 1
  }
  buf.to_string()
}

///|
pub fn tokenize(src : String) -> Array[@token.Token] raise LexError {
  let lex = Lexer::new(src)
  let out : Array[@token.Token] = []
  while true {
    lex.skip_ws()
    let start = lex.pos
    match lex.peek() {
      None => {
        out.push(@token.Token::new(Eof, start, start))
        break
      }
      Some(c) if is_digit(c) => {
        let n = lex.read_int()
        out.push(@token.Token::new(Int(n), start, lex.pos))
      }
      Some(c) if is_ident_start(c) => {
        let s = lex.read_ident()
        out.push(@token.Token::new(@token.keyword_or_ident(s), start, lex.pos))
      }
      Some('+') => {
        let _ = lex.advance()
        out.push(@token.Token::new(Plus, start, lex.pos))
      }
      Some('-') => {
        let _ = lex.advance()
        if lex.peek() == Some('>') {
          let _ = lex.advance()
          out.push(@token.Token::new(Arrow, start, lex.pos))
        } else {
          out.push(@token.Token::new(Minus, start, lex.pos))
        }
      }
      Some('*') => {
        let _ = lex.advance()
        out.push(@token.Token::new(Star, start, lex.pos))
      }
      Some('/') => {
        let _ = lex.advance()
        out.push(@token.Token::new(Slash, start, lex.pos))
      }
      Some('%') => {
        let _ = lex.advance()
        out.push(@token.Token::new(Percent, start, lex.pos))
      }
      Some('(') => {
        let _ = lex.advance()
        out.push(@token.Token::new(LParen, start, lex.pos))
      }
      Some(')') => {
        let _ = lex.advance()
        out.push(@token.Token::new(RParen, start, lex.pos))
      }
      Some(',') => {
        let _ = lex.advance()
        out.push(@token.Token::new(Comma, start, lex.pos))
      }
      Some(';') => {
        let _ = lex.advance()
        out.push(@token.Token::new(Semi, start, lex.pos))
      }
      Some('=') => {
        let _ = lex.advance()
        if lex.peek() == Some('=') {
          let _ = lex.advance()
          out.push(@token.Token::new(EqEq, start, lex.pos))
        } else {
          out.push(@token.Token::new(Eq, start, lex.pos))
        }
      }
      Some('!') => {
        let _ = lex.advance()
        if lex.peek() == Some('=') {
          let _ = lex.advance()
          out.push(@token.Token::new(BangEq, start, lex.pos))
        } else {
          raise UnexpectedChar('!', start)
        }
      }
      Some('<') => {
        let _ = lex.advance()
        if lex.peek() == Some('=') {
          let _ = lex.advance()
          out.push(@token.Token::new(Le, start, lex.pos))
        } else {
          out.push(@token.Token::new(Lt, start, lex.pos))
        }
      }
      Some('>') => {
        let _ = lex.advance()
        if lex.peek() == Some('=') {
          let _ = lex.advance()
          out.push(@token.Token::new(Ge, start, lex.pos))
        } else {
          out.push(@token.Token::new(Gt, start, lex.pos))
        }
      }
      Some(other) => raise UnexpectedChar(other, start)
    }
  }
  out
}
`,
    "lexer/lexer_test.mbt": `///|
test "tokenize arithmetic and keywords" {
  let toks = @lexer.tokenize("let x = 10 + 20 * 3 in if x >= 70 then x else 0")
  assert_eq(toks.length(), 18)
  assert_eq(toks[0].kind, @token.Let)
  assert_eq(toks[1].kind, @token.Ident("x"))
  assert_eq(toks[3].kind, @token.Int(10))
}
`,
    "ast/moon.pkg": `\n`,
    "ast/ast.mbt": `///|
#derive(Eq, Debug)
pub(all) enum BinOp {
  Add
  Sub
  Mul
  Div
  Mod
  Eq
  Ne
  Lt
  Le
  Gt
  Ge
}

///|
#derive(Eq, Debug)
pub(all) enum Expr {
  Lit(Int)
  Var(String)
  Neg(Expr)
  Bin(BinOp, Expr, Expr)
  Let(String, Expr, Expr)
  If(Expr, Expr, Expr)
  Lam(String, Expr)
  App(Expr, Expr)
}

///|
pub fn count_nodes(e : Expr) -> Int {
  match e {
    Lit(_) | Var(_) => 1
    Neg(a) => 1 + count_nodes(a)
    Bin(_, l, r) => 1 + count_nodes(l) + count_nodes(r)
    Let(_, v, b) => 1 + count_nodes(v) + count_nodes(b)
    If(c, t, f) => 1 + count_nodes(c) + count_nodes(t) + count_nodes(f)
    Lam(_, b) => 1 + count_nodes(b)
    App(f, a) => 1 + count_nodes(f) + count_nodes(a)
  }
}

///|
pub fn fold_constants(e : Expr) -> Expr {
  match e {
    Lit(_) | Var(_) => e
    Neg(a) =>
      match fold_constants(a) {
        Lit(v) => Lit(-v)
        other => Neg(other)
      }
    Bin(op, l, r) => {
      let lf = fold_constants(l)
      let rf = fold_constants(r)
      match (lf, rf) {
        (Lit(a), Lit(b)) =>
          match op {
            Add => Lit(a + b)
            Sub => Lit(a - b)
            Mul => Lit(a * b)
            Div => if b != 0 { Lit(a / b) } else { Bin(op, lf, rf) }
            Mod => if b != 0 { Lit(a % b) } else { Bin(op, lf, rf) }
            Eq => Lit(if a == b { 1 } else { 0 })
            Ne => Lit(if a != b { 1 } else { 0 })
            Lt => Lit(if a < b { 1 } else { 0 })
            Le => Lit(if a <= b { 1 } else { 0 })
            Gt => Lit(if a > b { 1 } else { 0 })
            Ge => Lit(if a >= b { 1 } else { 0 })
          }
        _ => Bin(op, lf, rf)
      }
    }
    Let(name, v, b) => Let(name, fold_constants(v), fold_constants(b))
    If(c, t, f) =>
      match fold_constants(c) {
        Lit(v) => if v != 0 { fold_constants(t) } else { fold_constants(f) }
        cf => If(cf, fold_constants(t), fold_constants(f))
      }
    Lam(p, b) => Lam(p, fold_constants(b))
    App(f, a) => App(fold_constants(f), fold_constants(a))
  }
}
`,
    "parser/moon.pkg": `import {\n  "demo/exprlang/token",\n  "demo/exprlang/lexer",\n  "demo/exprlang/ast",\n}\n`,
    "parser/parser.mbt": `///|
#derive(Debug)
pub suberror ParseError {
  UnexpectedToken(@token.Token)
  ExpectedToken(String, @token.Token)
  Lex(@lexer.LexError)
}

///|
priv struct Parser {
  tokens : Array[@token.Token]
  mut pos : Int
}

///|
fn Parser::peek(self : Parser) -> @token.Token {
  if self.pos < self.tokens.length() {
    self.tokens[self.pos]
  } else {
    self.tokens[self.tokens.length() - 1]
  }
}

///|
fn Parser::advance(self : Parser) -> @token.Token {
  let tok = self.peek()
  if self.pos + 1 < self.tokens.length() {
    self.pos += 1
  }
  tok
}

///|
fn Parser::expect(
  self : Parser,
  kind : @token.TokenKind,
  label : String,
) -> Unit raise ParseError {
  let tok = self.peek()
  if tok.kind == kind {
    let _ = self.advance()
  } else {
    raise ExpectedToken(label, tok)
  }
}

///|
fn token_to_binop(kind : @token.TokenKind) -> @ast.BinOp? {
  match kind {
    Plus => Some(Add)
    Minus => Some(Sub)
    Star => Some(Mul)
    Slash => Some(Div)
    Percent => Some(Mod)
    EqEq => Some(Eq)
    BangEq => Some(Ne)
    Lt => Some(Lt)
    Le => Some(Le)
    Gt => Some(Gt)
    Ge => Some(Ge)
    _ => None
  }
}

///|
fn Parser::parse_atom(self : Parser) -> @ast.Expr raise ParseError {
  let tok = self.peek()
  match tok.kind {
    Int(n) => {
      let _ = self.advance()
      @ast.Lit(n)
    }
    Ident(name) => {
      let _ = self.advance()
      @ast.Var(name)
    }
    Minus => {
      let _ = self.advance()
      @ast.Neg(self.parse_atom())
    }
    LParen => {
      let _ = self.advance()
      let inner = self.parse_expr(0)
      self.expect(RParen, ")")
      inner
    }
    Let => {
      let _ = self.advance()
      let name = match self.advance().kind {
        Ident(s) => s
        _ => raise ExpectedToken("identifier", tok)
      }
      self.expect(Eq, "=")
      let val = self.parse_expr(0)
      self.expect(In, "in")
      let body = self.parse_expr(0)
      @ast.Let(name, val, body)
    }
    If => {
      let _ = self.advance()
      let cond = self.parse_expr(0)
      self.expect(Then, "then")
      let t = self.parse_expr(0)
      self.expect(Else, "else")
      let f = self.parse_expr(0)
      @ast.If(cond, t, f)
    }
    Fn => {
      let _ = self.advance()
      let param = match self.advance().kind {
        Ident(s) => s
        _ => raise ExpectedToken("parameter name", tok)
      }
      self.expect(Arrow, "->")
      let body = self.parse_expr(0)
      @ast.Lam(param, body)
    }
    _ => raise UnexpectedToken(tok)
  }
}

///|
fn Parser::parse_call(self : Parser) -> @ast.Expr raise ParseError {
  let mut expr = self.parse_atom()
  while self.peek().kind == LParen {
    let _ = self.advance()
    let arg = self.parse_expr(0)
    self.expect(RParen, ")")
    expr = @ast.App(expr, arg)
  }
  expr
}

///|
fn Parser::parse_expr(self : Parser, min_prec : Int) -> @ast.Expr raise ParseError {
  let mut lhs = self.parse_call()
  while true {
    let tok = self.peek()
    let prec = @token.precedence(tok.kind)
    if prec == 0 || prec < min_prec {
      break
    }
    match token_to_binop(tok.kind) {
      None => break
      Some(op) => {
        let _ = self.advance()
        let rhs = self.parse_expr(prec + 1)
        lhs = @ast.Bin(op, lhs, rhs)
      }
    }
  }
  lhs
}

///|
pub fn parse(src : String) -> @ast.Expr raise ParseError {
  let tokens = @lexer.tokenize(src) catch { e => raise Lex(e) }
  let p : Parser = { tokens, pos: 0 }
  let expr = p.parse_expr(0)
  p.expect(Eof, "end of input")
  expr
}
`,
    "eval/moon.pkg": `import {\n  "demo/exprlang/ast",\n  "demo/exprlang/parser",\n}\n`,
    "eval/eval.mbt": `///|
#derive(Debug)
pub suberror EvalError {
  UnboundVar(String)
  TypeError(String)
  DivisionByZero
  Parse(@parser.ParseError)
}

///|
pub(all) enum Value {
  VInt(Int)
  VClosure(String, @ast.Expr, Env)
}

///|
pub struct Env {
  bindings : Array[(String, Value)]
}

///|
pub fn Env::empty() -> Env {
  { bindings: [] }
}

///|
fn Env::bind(self : Env, name : String, val : Value) -> Env {
  let next = self.bindings.copy()
  next.push((name, val))
  { bindings: next }
}

///|
fn Env::lookup(self : Env, name : String) -> Value? {
  let mut i = self.bindings.length() - 1
  while i >= 0 {
    let (k, v) = self.bindings[i]
    if k == name {
      return Some(v)
    }
    i -= 1
  }
  None
}

///|
pub fn eval_expr(expr : @ast.Expr, env : Env) -> Value raise EvalError {
  match expr {
    Lit(n) => VInt(n)
    Var(name) =>
      match env.lookup(name) {
        Some(v) => v
        None => raise UnboundVar(name)
      }
    Neg(a) =>
      match eval_expr(a, env) {
        VInt(n) => VInt(-n)
        _ => raise TypeError("expected int for unary minus")
      }
    Bin(op, l, r) => {
      let lv = eval_expr(l, env)
      let rv = eval_expr(r, env)
      match (lv, rv) {
        (VInt(a), VInt(b)) =>
          match op {
            Add => VInt(a + b)
            Sub => VInt(a - b)
            Mul => VInt(a * b)
            Div => if b == 0 { raise DivisionByZero } else { VInt(a / b) }
            Mod => if b == 0 { raise DivisionByZero } else { VInt(a % b) }
            Eq => VInt(if a == b { 1 } else { 0 })
            Ne => VInt(if a != b { 1 } else { 0 })
            Lt => VInt(if a < b { 1 } else { 0 })
            Le => VInt(if a <= b { 1 } else { 0 })
            Gt => VInt(if a > b { 1 } else { 0 })
            Ge => VInt(if a >= b { 1 } else { 0 })
          }
        _ => raise TypeError("binary operator requires ints")
      }
    }
    Let(name, val_expr, body) => {
      let v = eval_expr(val_expr, env)
      eval_expr(body, env.bind(name, v))
    }
    If(cond, t, f) =>
      match eval_expr(cond, env) {
        VInt(n) => if n != 0 { eval_expr(t, env) } else { eval_expr(f, env) }
        _ => raise TypeError("if condition must be int")
      }
    Lam(param, body) => VClosure(param, body, env)
    App(fn_expr, arg_expr) => {
      let fv = eval_expr(fn_expr, env)
      let av = eval_expr(arg_expr, env)
      match fv {
        VClosure(param, body, closed_env) =>
          eval_expr(body, closed_env.bind(param, av))
        _ => raise TypeError("cannot call non-function")
      }
    }
  }
}

///|
pub fn run_source(src : String) -> Int raise EvalError {
  let ast = @parser.parse(src) catch { e => raise Parse(e) }
  let folded = @ast.fold_constants(ast)
  match eval_expr(folded, Env::empty()) {
    VInt(n) => n
    VClosure(_, _, _) => raise TypeError("program evaluated to a function")
  }
}
`,
    "eval/eval_test.mbt": `///|
test "closures, let bindings, and arithmetic" {
  let prog =
    #|let make_adder = fn x -> fn y -> x + y in
    #|let add10 = make_adder(10) in
    #|let square = fn n -> n * n in
    #|square(add10(5)) + (100 / 4) - (17 % 5)
  assert_eq(@eval.run_source(prog), 248)
}

///|
test "conditionals and constant folding" {
  let prog =
    #|let a = 6 * 7 in
    #|if a == 42 then a * 2 + 16 else 0
  assert_eq(@eval.run_source(prog), 100)
}
`,
    "cmd/main/moon.pkg": `import {\n  "demo/exprlang/ast",\n  "demo/exprlang/parser",\n  "demo/exprlang/eval",\n}\n\npkgtype(kind: "executable")\n`,
    "cmd/main/main.mbt": `///|
fn main {
  let programs = [
    ("arithmetic", "1 + 2 * 3 + (4 * 5) - 6 / 2"),
    ("closure", "let mk = fn a -> fn b -> a * b + 1 in let f = mk(7) in f(6)"),
    ("branching", "let x = 21 * 2 in if x >= 42 then x * 10 + 7 else -1"),
    ("compose", "let twice = fn f -> fn x -> f(f(x)) in let inc = fn n -> n + 3 in twice(inc)(10)"),
  ]
  for item in programs {
    let (name, src) = item
    let parsed = @parser.parse(src) catch {
      _ => {
        println("\\{name}: parse error")
        continue
      }
    }
    let raw_nodes = @ast.count_nodes(parsed)
    let folded_nodes = @ast.count_nodes(@ast.fold_constants(parsed))
    let result = @eval.run_source(src) catch {
      _ => {
        println("\\{name}: eval error")
        continue
      }
    }
    println("\\{name} => \\{result} (ast nodes: \\{raw_nodes} -> folded: \\{folded_nodes})")
  }
}
`,
  },
};
