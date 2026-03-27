import { generateId } from "@ai-sdk/provider-utils"

const tools = new Set(["read", "write", "edit", "glob", "grep", "bash"])

type Call = {
  id: string
  name: string
  input: string
}

type Fail = {
  name: string
  error: string
  raw: string
}

export type ParseResult =
  | {
      kind: "call"
      call: Call
    }
  | {
      kind: "error"
      error: Fail
    }
  | undefined

function clean(text: string): string {
  return text.trim()
}

function normalize(text: string): string {
  return clean(text).toLowerCase().replace(/[^a-z0-9_-]/g, "")
}

function field(text: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i").exec(text)
  return match ? clean(match[1]) : undefined
}

function record(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return
    return value as Record<string, unknown>
  } catch {
    return
  }
}

function attrs(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  const iter = text.matchAll(/<parameter=([^>]+)>([\s\S]*?)<\/parameter>/gi)
  for (const item of iter) {
    const key = normalize(item[1] ?? "")
    const value = clean(item[2] ?? "")
    if (!key || value === "") continue
    out[key] = value
  }
  return out
}

function pick(map: Record<string, string>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = map[normalize(key)]
    if (value !== undefined) return value
  }
}

function bool(text: string | undefined): boolean | undefined {
  if (!text) return
  const value = text.toLowerCase()
  if (["true", "1", "yes"].includes(value)) return true
  if (["false", "0", "no"].includes(value)) return false
}

function strings(raw: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(raw)
      .filter(
        (item): item is [string, string | number | boolean] =>
          typeof item[1] === "string" || typeof item[1] === "number" || typeof item[1] === "boolean",
      )
      .map(([key, value]) => [normalize(key), clean(String(value))]),
  )
}

function args(tool: string, raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const map = strings(raw)

  if (tool === "read") {
    const filePath = pick(map, ["filePath", "path", "file", "absolute_path", "absolutePath", "name"])
    return filePath ? { filePath } : undefined
  }

  if (tool === "write") {
    const filePath = pick(map, ["filePath", "path", "file", "absolute_path"])
    const content = pick(map, ["content", "text", "value", "newString", "new_string"])
    return filePath && content !== undefined ? { filePath, content } : undefined
  }

  if (tool === "edit") {
    const filePath = pick(map, ["filePath", "path", "file", "absolute_path"])
    const oldString = pick(map, ["oldString", "old_string", "old", "find", "search"])
    const newString = pick(map, ["newString", "new_string", "new", "replace", "replacement"])
    const replaceAll = bool(pick(map, ["replaceAll", "replace_all"]))
    return filePath && oldString !== undefined && newString !== undefined
      ? {
          filePath,
          oldString,
          newString,
          ...(replaceAll !== undefined ? { replaceAll } : {}),
        }
      : undefined
  }

  if (tool === "glob") {
    const pattern = pick(map, ["pattern", "glob"])
    const path = pick(map, ["path", "dir", "directory"])
    return pattern
      ? {
          pattern,
          ...(path ? { path } : {}),
        }
      : undefined
  }

  if (tool === "grep") {
    const pattern = pick(map, ["pattern", "query", "search"])
    const path = pick(map, ["path", "dir", "directory"])
    const include = pick(map, ["include", "glob"])
    return pattern
      ? {
          pattern,
          ...(path ? { path } : {}),
          ...(include ? { include } : {}),
        }
      : undefined
  }

  if (tool === "bash") {
    const command = pick(map, ["command", "cmd", "script", "bash"])
    const workdir = pick(map, ["workdir", "cwd", "path", "dir"])
    const timeout = pick(map, ["timeout"])
    return command
      ? {
          command,
          description: "Runs shell command",
          ...(workdir ? { workdir } : {}),
          ...(timeout && Number.isFinite(Number(timeout)) ? { timeout: Number(timeout) } : {}),
        }
      : undefined
  }
}

function fail(name: string, error: string, raw: string): ParseResult {
  return {
    kind: "error",
    error: {
      name,
      error,
      raw,
    },
  }
}

function call(name: string, input: Record<string, unknown>): ParseResult {
  return {
    kind: "call",
    call: {
      id: generateId(),
      name,
      input: JSON.stringify(input),
    },
  }
}

function source(body: Record<string, unknown>): Record<string, unknown> {
  if (typeof body.arguments === "string") return record(body.arguments) ?? {}
  if (body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)) {
    return body.arguments as Record<string, unknown>
  }
  if (body.input && typeof body.input === "object" && !Array.isArray(body.input)) {
    return body.input as Record<string, unknown>
  }
  if (body.parameters && typeof body.parameters === "object" && !Array.isArray(body.parameters)) {
    return body.parameters as Record<string, unknown>
  }
  return {}
}

function parseJson(raw: string): ParseResult {
  const body = record(raw)
  if (!body?.name || typeof body.name !== "string") return
  const tool = normalize(body.name)
  if (!tools.has(tool)) return fail(tool || "unknown", `Unsupported tool '${body.name}'`, raw)
  const input = args(tool, source(body))
  if (!input) return fail(tool, `Unable to map arguments for tool '${tool}'`, raw)
  return call(tool, input)
}

function parseFunction(raw: string): ParseResult {
  const match = /<function=([^>\s]+)>([\s\S]*?)<\/function>/i.exec(raw)
  if (!match) return
  const tool = normalize(match[1] ?? "")
  if (!tools.has(tool)) return fail(tool || "unknown", `Unsupported tool '${match[1]}'`, raw)
  const body = clean(match[2] ?? "")
  const json = record(body)
  const params = json ? args(tool, json) : args(tool, attrs(body))
  const input = params ?? (tool === "bash" && body ? { command: body, description: "Runs shell command" } : undefined)
  if (!input) return fail(tool, `Unable to map arguments for tool '${tool}'`, raw)
  return call(tool, input)
}

function parseToolCall(raw: string): ParseResult {
  const match = /<tool_call>([\s\S]*?)<\/tool_call>/i.exec(raw)
  if (!match) return
  const body = clean(match[1] ?? "")
  const nested = parse(body)
  if (nested) return nested
  const tool = normalize(field(body, "tool") ?? field(body, "name") ?? "")
  if (!tool) return fail("unknown", "Missing tool name in <tool_call>", raw)
  if (!tools.has(tool)) return fail(tool, `Unsupported tool '${tool}'`, raw)
  const json = record(field(body, "arguments") ?? field(body, "input") ?? "")
  const input = json ? args(tool, json) : args(tool, attrs(body))
  if (!input) return fail(tool, `Unable to map arguments for tool '${tool}'`, raw)
  return call(tool, input)
}

function parse(text: string): ParseResult {
  const raw = clean(text)
  if (!raw) return
  return parseJson(raw) ?? parseFunction(raw) ?? parseToolCall(raw)
}

export namespace ToolCallFallback {
  export function parse(text: string): ParseResult {
    return parse(text)
  }

  export function hasCall(result: ParseResult): result is Extract<NonNullable<ParseResult>, { kind: "call" }> {
    return result?.kind === "call"
  }

  export function hasError(result: ParseResult): result is Extract<NonNullable<ParseResult>, { kind: "error" }> {
    return result?.kind === "error"
  }
}
