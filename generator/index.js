const { createClient } = require('redis')
const { startWindfarm } = require('./windfarm')

const client = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' })
client.on('error', (err) => console.error('Redis error:', err.message))

const main = async () => {
    await client.connect()
    console.log('Connected to Redis, writing the wind farm data')
    await startWindfarm(client)
}

main().catch((err) => {
    console.error(err)
    process.exit(1)
})
