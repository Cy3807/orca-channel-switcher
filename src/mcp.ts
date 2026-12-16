import type { IncomingMessage, ServerResponse } from 'node:http'
import { mediaTools, VideoJobError, type FetchVideo, type Generation } from './media.ts'

const versions = ['2025-11-25', '2025-06-18', '2025-03-26']
const maxBodyBytes = 128 * 1024

type Field = {
  type: 'string' | 'integer' | 'array'
  enum?: readonly string[]
  maxLength?: number
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  items?: Field
}
const text = (maxLength: number): Field => ({ type: 'string', maxLength })
const choice = (...values: string[]): Field => ({ type: 'string', enum: values })
const integer = (maximum: number): Field => ({ type: 'integer', minimum: 1, maximum })
const common = { prompt: text(65_536), output_path: text(4096), channel: text(160), model: text(160), size: text(40) }
const imageFields = {
  ...common, quality: choice('low', 'medium', 'high'), background: choice('transparent', 'opaque', 'auto'),
  output_format: choice('png', 'webp', 'jpeg'),
}
function tool(name: string, description: string, properties: Record<string, Field>, required: string[]) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }
}

const tools = [
  tool('list_media_channels', 'List configured image and video channels with their defaults and failover order.', {}, []),
  tool('generate_image', 'Generate an image and write it to a local file.', imageFields, ['prompt', 'output_path']),
  tool('edit_image', 'Generate an image using local reference images.', {
    ...imageFields, reference_images: { type: 'array', items: text(4096), minItems: 1, maxItems: 16 },
  }, ['prompt', 'output_path', 'reference_images']),
  tool('generate_video', 'Generate a video, wait for completion, and write it to a local file. On timeout after job creation, returns the job_id for fetch_video.', {
    ...common, reference_image: text(4096), seconds: integer(600), timeout_seconds: integer(1800),
  }, ['prompt', 'output_path']),
  tool('fetch_video', 'Poll an existing video generation job by job_id and save the completed video to a local file without creating a new paid job.', {
    job_id: text(256), output_path: text(4096), channel: text(160), timeout_seconds: integer(1800),
  }, ['job_id', 'output_path']),
]

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function valid(value: unknown, field: Field): boolean {
  if (field.type === 'string') return typeof value === 'string' && !!value.trim()
    && value.length <= (field.maxLength ?? 4096) && (!field.enum || field.enum.includes(value))
  if (field.type === 'integer') return typeof value === 'number' && Number.isInteger(value)
    && value >= field.minimum! && value <= field.maximum!
  return Array.isArray(value) && value.length >= field.minItems! && value.length <= field.maxItems!
    && value.every((item) => valid(item, field.items!))
}

function inputMatches(input: unknown, { required, properties }: typeof tools[number]['inputSchema']) {
  return object(input) && required.every((name) => Object.hasOwn(input, name))
    && Object.entries(input).every(([name, value]) => Object.hasOwn(properties, name) && valid(value, properties[name]))
}

function send(res: ServerResponse, status: number, body?: object) {
  if (res.destroyed) return
  if (body) res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.statusCode = status
  res.end(body && JSON.stringify(body))
}

export function mcpHandler(media: ReturnType<typeof mediaTools>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const origin = req.headers.origin
    if ((origin !== undefined && origin !== 'http://127.0.0.1' && origin !== 'http://localhost')
      || !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(req.headers.host ?? '')) {
      req.resume()
      return send(res, 403, { error: 'Forbidden origin or host' })
    }
    if (req.method !== 'POST') {
      req.resume()
      if (req.method === 'DELETE') return send(res, 200)
      res.setHeader('allow', 'POST, DELETE')
      return send(res, 405)
    }
    const rpc = (id: unknown, response: object, status = 200) => send(res, status, { jsonrpc: '2.0', id, ...response })
    const error = (id: unknown, code: number, message: string, status?: number) => rpc(id, { error: { code, message } }, status)
    const version = req.headers['mcp-protocol-version']
    if (version !== undefined && (typeof version !== 'string' || !versions.includes(version))) {
      req.resume()
      return error(null, -32600, 'Unsupported MCP protocol version', 400)
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      req.resume()
      return error(null, -32600, 'Content-Type must be application/json', 415)
    }
    let message: unknown
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > maxBodyBytes) {
        req.resume()
        return error(null, -32600, 'Request exceeds size limit', 413)
      }
      chunks.push(chunk)
    }
    try {
      message = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      return error(null, -32700, 'Parse error', 400)
    }
    if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return error(null, -32600, 'Invalid request', 400)
    }
    const { id, method, params } = message
    if (id === undefined) {
      if (method.startsWith('notifications/')) return send(res, 202)
      return error(null, -32600, 'Request id is required', 400)
    }
    if (typeof id !== 'string' && typeof id !== 'number') return error(null, -32600, 'Invalid request id', 400)
    if (method === 'initialize') {
      const requested = object(params) && params.protocolVersion
      return rpc(id, { result: {
        protocolVersion: typeof requested === 'string' && versions.includes(requested) ? requested : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'channel-switcher-media', version: '0.2.0' },
      } })
    }
    if (method === 'ping') return rpc(id, { result: {} })
    if (method === 'tools/list') return rpc(id, { result: { tools } })
    if (method !== 'tools/call') return error(id, -32601, 'Method not found')
    if (!object(params)) return error(id, -32602, 'Invalid tool call')
    const selected = tools.find(({ name }) => name === params.name)
    const args = params.arguments ?? {}
    if (!selected || !inputMatches(args, selected.inputSchema)) return error(id, -32602, 'Unknown tool or invalid arguments')

    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      const result = selected.name === 'list_media_channels' ? media.list()
        : selected.name === 'fetch_video' ? await media.fetchVideo(args as FetchVideo, controller.signal)
        : await media.generate(
          selected.name === 'generate_video' ? 'video' : 'image', args as Generation, controller.signal,
        )
      rpc(id, { result: { content: [{ type: 'text', text: JSON.stringify(result) }] } })
    } catch (error) {
      // Only errors created by the media layer may leave the worker. Never return upstream bodies.
      const message = error instanceof VideoJobError
        ? error.message
        : error instanceof Error && /^(文件路径无效|无法写入输出路径|指定媒体渠道不存在|请在渠道切换面板配置媒体主备链|参考图无法读取或超过 32 MiB|媒体请求已取消|视频任务 ID 无效|媒体生成失败（HTTP \d{3}）|媒体生成或保存失败，请检查协议、参考图和输出路径)$/.test(error.message)
          ? error.message : '媒体请求失败'
      rpc(id, { result: { isError: true, content: [{ type: 'text', text: message }] } })
    }
  }
}
