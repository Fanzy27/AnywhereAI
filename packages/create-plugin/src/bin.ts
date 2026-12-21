#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { scaffoldPlugin, type PluginTemplateKind } from './index.ts'

const HELP = [
  'Usage: create-anywhereai-plugin <dir> [options]',
  '',
  'Options:',
  '  --id <plugin.id>         Reverse-domain plugin ID (e.g. community.my-notes)',
  '  --slug <slug>            Short slug [a-z0-9]{2,16}',
  '  --template <kind>        sdui-only | bot-and-tools | webview-companion | workspace-devops',
  '  --name <displayName>     Human-readable plugin name',
  '  --description <text>     Short description',
  '  --author <name>          Author name',
  '  --force                  Allow writing into a non-empty directory',
  '  --json                   Output structured JSON',
].join('\n')

try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      id: { type: 'string' },
      slug: { type: 'string' },
      template: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      author: { type: 'string' },
      force: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })

  if (values.help) {
    console.log(HELP)
    process.exit(0)
  }

  const targetDir = positionals[0]
  if (!targetDir) {
    console.log(HELP)
    process.exit(1)
  }

  const res = scaffoldPlugin({
    targetDir,
    id: values.id,
    slug: values.slug,
    displayName: values.name,
    description: values.description,
    author: values.author,
    template: values.template as PluginTemplateKind | undefined,
    force: values.force,
  })
  if (values.json) {
    console.log(JSON.stringify(res, null, 2))
  } else {
    console.log(`Created AnywhereAI plugin "${res.pluginId}" (slug=${res.slug}, template=${res.template}) in ${res.dir}`)
    console.log(`Generated ${res.files.length} file(s): ${res.files.join(', ')}`)
  }
} catch (err) {
  console.error(`[create-plugin] ERROR: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
