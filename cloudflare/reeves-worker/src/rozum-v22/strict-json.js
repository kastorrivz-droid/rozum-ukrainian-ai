export class StrictJsonError extends SyntaxError {
  constructor(code, message, path = "$") {
    super(message);
    this.name = "StrictJsonError";
    this.code = code;
    this.path = path;
  }
}

class JsonScanner {
  constructor(source) {
    this.source = source;
    this.index = 0;
  }

  skipWhitespace() {
    while (/\s/.test(this.source[this.index] ?? "") && " \t\r\n".includes(this.source[this.index])) this.index += 1;
  }

  parse() {
    this.skipWhitespace();
    this.parseValue("$");
    this.skipWhitespace();
    if (this.index !== this.source.length) throw new StrictJsonError("ERR_JSON_SYNTAX", "unexpected trailing JSON data");
  }

  parseValue(path) {
    this.skipWhitespace();
    const token = this.source[this.index];
    if (token === "{") return this.parseObject(path);
    if (token === "[") return this.parseArray(path);
    if (token === '"') return this.parseString();
    if (token === "t") return this.consumeLiteral("true");
    if (token === "f") return this.consumeLiteral("false");
    if (token === "n") return this.consumeLiteral("null");
    return this.parseNumber();
  }

  parseObject(path) {
    this.index += 1;
    this.skipWhitespace();
    if (this.source[this.index] === "}") {
      this.index += 1;
      return;
    }
    const names = new Set();
    while (this.index < this.source.length) {
      this.skipWhitespace();
      if (this.source[this.index] !== '"') throw new StrictJsonError("ERR_JSON_SYNTAX", "object key must be a string", path);
      const key = this.parseString();
      const keyPath = `${path}[${JSON.stringify(key)}]`;
      if (names.has(key)) throw new StrictJsonError("ERR_DUPLICATE_JSON_KEY", `duplicate object key ${JSON.stringify(key)}`, keyPath);
      names.add(key);
      this.skipWhitespace();
      if (this.source[this.index] !== ":") throw new StrictJsonError("ERR_JSON_SYNTAX", "missing colon after object key", keyPath);
      this.index += 1;
      this.parseValue(keyPath);
      this.skipWhitespace();
      if (this.source[this.index] === "}") {
        this.index += 1;
        return;
      }
      if (this.source[this.index] !== ",") throw new StrictJsonError("ERR_JSON_SYNTAX", "missing comma in object", path);
      this.index += 1;
    }
    throw new StrictJsonError("ERR_JSON_SYNTAX", "unterminated object", path);
  }

  parseArray(path) {
    this.index += 1;
    this.skipWhitespace();
    if (this.source[this.index] === "]") {
      this.index += 1;
      return;
    }
    let item = 0;
    while (this.index < this.source.length) {
      this.parseValue(`${path}[${item}]`);
      item += 1;
      this.skipWhitespace();
      if (this.source[this.index] === "]") {
        this.index += 1;
        return;
      }
      if (this.source[this.index] !== ",") throw new StrictJsonError("ERR_JSON_SYNTAX", "missing comma in array", path);
      this.index += 1;
    }
    throw new StrictJsonError("ERR_JSON_SYNTAX", "unterminated array", path);
  }

  parseString() {
    const start = this.index;
    this.index += 1;
    while (this.index < this.source.length) {
      const token = this.source[this.index];
      if (token === '"') {
        this.index += 1;
        return JSON.parse(this.source.slice(start, this.index));
      }
      if (token === "\\") {
        this.index += 2;
        if (this.source[this.index - 1] === "u") this.index += 4;
      } else {
        this.index += 1;
      }
    }
    throw new StrictJsonError("ERR_JSON_SYNTAX", "unterminated string");
  }

  consumeLiteral(literal) {
    if (this.source.slice(this.index, this.index + literal.length) !== literal) {
      throw new StrictJsonError("ERR_JSON_SYNTAX", `invalid token at offset ${this.index}`);
    }
    this.index += literal.length;
  }

  parseNumber() {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.source.slice(this.index));
    if (!match) throw new StrictJsonError("ERR_JSON_SYNTAX", `invalid value at offset ${this.index}`);
    this.index += match[0].length;
  }
}

export function parseJsonStrict(raw) {
  const value = JSON.parse(raw);
  new JsonScanner(raw).parse();
  return value;
}
