#!/usr/bin/env bun
/**
 * Writes the plugin's ListTools result and MCP instructions to test/golden/ (tools.json,
 * instructions.txt). Imports only lib.ts: no bot login, no .env or access.json.
 *
 *   bun test/snapshot-tools.ts
 *
 * lib.test.ts checks the live constants against these files; rerun this only when a tool or the
 * instructions change on purpose.
 */
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { INSTRUCTIONS, TOOLS } from '../lib.ts'

const dir = join(import.meta.dir, 'golden')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'tools.json'), JSON.stringify(TOOLS, null, 2) + '\n')
writeFileSync(join(dir, 'instructions.txt'), INSTRUCTIONS)
process.stdout.write(`wrote ${TOOLS.length} tools and ${INSTRUCTIONS.length} chars of instructions to ${dir}\n`)
