import { EventEmitter } from 'node:events'
import * as os from 'node:os'
import { setTimeout } from 'node:timers/promises'

import { Channel, ChannelModel, Options, connect } from 'amqplib'

import { Logger } from '@diia-inhouse/types'

import { ConnectionStatus, ReconnectOptions, SocketOptions } from '../../interfaces/providers/rabbitmq/amqpConnection.js'

const defaultSocketOptions: SocketOptions = {
    clientProperties: {
        hostname: os.hostname(),
    },
}

const defaultReconnectTimeoutMs = 5000

export class AmqpConnection extends EventEmitter {
    private reconnectEnabled = false

    private reconnectTimeout = defaultReconnectTimeoutMs

    private connection?: ChannelModel

    private connectionStatus = ConnectionStatus.Init

    constructor(
        private readonly connectOptions: Options.Connect,
        private readonly logger: Logger,
        private readonly reconnectOptions: ReconnectOptions | undefined = undefined,
        private readonly socketOptions: SocketOptions = defaultSocketOptions,
    ) {
        super()

        if (this.reconnectOptions) {
            const { reconnectEnabled, reconnectTimeout } = this.reconnectOptions

            this.reconnectEnabled = reconnectEnabled || this.reconnectEnabled
            this.reconnectTimeout = reconnectTimeout || this.reconnectTimeout
        }
    }

    async connect(): Promise<void> {
        this.connectionStatus = ConnectionStatus.Connecting
        try {
            this.connection = await connect(this.connectOptions, this.socketOptions)
            this.connectionStatus = ConnectionStatus.Connected
            this.logger.info('Connection to RabbitMQ is created')
            this.logger.info('Connection is ready')
            this.emit('ready')

            this.connection?.on('close', async () => {
                const closedByRequest = this.connectionStatus === ConnectionStatus.Closing

                this.connectionStatus = ConnectionStatus.Closed
                if (closedByRequest) {
                    return
                }

                if (this.reconnectEnabled) {
                    await this.reconnect()
                    this.logger.warn('Successful reconnect')
                } else {
                    this.logger.warn('Reconnect is disabled in config')
                }
            })

            this.connection?.on('error', async (err) => {
                this.logger.error('Connection error', { err })
            })
        } catch (err) {
            this.logger.error('Creating connection to Rabbit MQ error', { err })
            if (this.reconnectEnabled) {
                await this.reconnect()
                this.logger.warn('Successful reconnect')
            } else {
                throw err
            }
        }
    }

    async createChannel(queueName?: string): Promise<Channel> {
        this.logger.info('Creating channel to RabbitMQ...', { queueName })
        if (!this.connection) {
            throw new Error('RabbitMQ connection is not initialized')
        }

        try {
            const channel: Channel = await this.connection.createChannel()

            channel.on('cancel', (consumerTag) => {
                this.logger.info(`Consumer with tag ${consumerTag} was cancelled.`)
            })

            channel.on('close', async () => {
                this.logger.info('Channel was closed.')
            })

            channel.on('error', (err) => {
                this.logger.error('Channel on error', { err })
            })

            this.logger.info('Channel to RabbitMQ is created', { queueName })

            return channel
        } catch (err) {
            this.logger.error('Creating channel to Rabbit MQ error', { err })

            if (this.reconnectEnabled) {
                await this.reconnect()

                return await this.createChannel(queueName)
            }

            throw err
        }
    }

    async reconnect(): Promise<void> {
        this.connectionStatus = ConnectionStatus.Reconnecting
        this.logger.info(`Try to reconnect to Rabbit MQ in ${this.reconnectTimeout} ms`)
        await setTimeout(this.reconnectTimeout)
        await this.connect()
    }

    async closeConnection(): Promise<void> {
        if (!this.connection) {
            return
        }

        this.connectionStatus = ConnectionStatus.Closing
        await this.connection?.close()
        this.logger.info('Connection was closed')
    }

    getStatus(): ConnectionStatus {
        return this.connectionStatus
    }
}
