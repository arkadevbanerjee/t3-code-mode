// Writes 20 linked pages of made-up orders, like an API list with a "next" cursor, and the right answer.
// node make-pages.mjs <empty folder> <answer file>
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [, , dir, answerFile] = process.argv
let seed = 7
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647)
const pick = (list) => list[Math.floor(random() * list.length)]
const name = () => Array.from({ length: 10 }, () => pick([...'abcdefghijkmnpqrstuvwxyz23456789'])).join('')

const cities = ['Agra', 'Bhopal', 'Kanpur', 'Meerut', 'Rohtak', 'Sagar']
const cursors = Array.from({ length: 20 }, name)
const failed = []
mkdirSync(dir, { recursive: true })
cursors.forEach((cursor, page) => {
  const orders = Array.from({ length: 30 }, (_, i) => ({
    id: page * 30 + i + 1,
    city: pick(cities),
    status: pick(['delivered', 'delivered', 'delivered', 'failed']),
    amount: 50 + Math.floor(random() * 900),
  }))
  failed.push(...orders.filter((order) => order.status === 'failed'))
  const lines = orders.map((order) => JSON.stringify(order)).join(',\n')
  writeFileSync(join(dir, cursor + '.json'), '{"orders":[\n' + lines + '\n],\n"next":' + JSON.stringify(cursors[page + 1] ?? null) + '}\n')
})
const perCity = Object.fromEntries(cities.map((city) => [city, failed.filter((order) => order.city === city).length]))
const answer = { first: cursors[0], failed: failed.length, amount: failed.reduce((sum, order) => sum + order.amount, 0), ...perCity }
writeFileSync(answerFile, JSON.stringify(answer, null, 1))
