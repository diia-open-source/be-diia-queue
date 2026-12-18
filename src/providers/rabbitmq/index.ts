import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'

import lodash from 'lodash'

import { MetricsService } from '@diia-inhouse/diia-metrics'
import { Logger } from '@diia-inhouse/types'

import constants from '../../constants.js'
import { ConnectionStatus, emptyMessageBrokerServiceConfig, PublishingResult } from '../../interfaces/index.js'
import { ExchangeOptions, MessageBrokerServiceConfig, QueueOptions } from '../../interfaces/messageBrokerServiceConfig.js'
import { MessageHandler } from '../../interfaces/messageHandler.js'
import { PublishDirectMessageOptions, PublishOptions } from '../../interfaces/options.js'
import {
    ConnectionClientType,
    ConnectionList,
    ExportConfig,
    QueueMessageData,
    RabbitMQConfig,
    RabbitMQStatus,
} from '../../interfaces/providers/rabbitmq/index.js'
import {
    EventName,
    QueueConfigByQueueName,
    QueueName,
    ServiceConfigByConfigType,
    TopicConfigByConfigType,
} from '../../interfaces/queueConfig/index.js'
import { QueueContext } from '../../interfaces/queueContext.js'
import RabbitMQMetricsService from '../../services/metrics.js'
import { AmqpAsserter } from './amqpAsserter.js'
import { AmqpConnection } from './amqpConnection.js'
import { AmqpListener } from './amqpListener.js'
import { AmqpPublisher } from './amqpPublisher.js'
import { MessageHeaders } from './amqpPublisher.types.js'

export class RabbitMQProvider extends EventEmitter {
    private initializingLock?: Promise<void>

    private listener?: AmqpListener

    private publisher?: AmqpPublisher

    private asserter?: AmqpAsserter

    private connectionList: ConnectionList = {
        [ConnectionClientType.Listener]: {},
        [ConnectionClientType.Asserter]: {},
        [ConnectionClientType.Publisher]: {},
    }

    private readonly publishTimeout = 10_000

    private readonly directResponseTimeout = 10_000

    private readonly throwOnPublishTimeout = true

    private readonly publisherIsNotInitializedErrorMsg = 'Publisher is not initialized'

    private readonly rabbitMQMetricsService: RabbitMQMetricsService

    constructor(
        private readonly systemServiceName: string,
        private readonly rabbitmqConfig: RabbitMQConfig,
        private readonly serviceConfig: ServiceConfigByConfigType,
        private readonly topicsConfig: TopicConfigByConfigType,
        private readonly portalEvents: EventName[],
        private readonly logger: Logger,
        private readonly metrics: MetricsService,
        private readonly asyncLocalStorage: AsyncLocalStorage<QueueContext> | undefined = undefined,
        private readonly queuesConfig: QueueConfigByQueueName | undefined = undefined,
        private readonly messageBrokerServiceConfig: MessageBrokerServiceConfig | undefined = undefined,
    ) {
        super()

        this.rabbitMQMetricsService = new RabbitMQMetricsService(this.metrics)
    }

    getConfig(): ExportConfig {
        return {
            topics: this.topicsConfig,
            rabbit: this.rabbitmqConfig,
            service: this.serviceConfig,
            portalEvents: this.portalEvents,
            queues: this.queuesConfig ?? {},
        }
    }

    getMessageBrokerServiceConfig(): MessageBrokerServiceConfig {
        if (!this.messageBrokerServiceConfig) {
            return {
                queuesOptions: [],
                exchangesOptions: [],
            }
        }

        return this.messageBrokerServiceConfig
    }

    async init(config: MessageBrokerServiceConfig = emptyMessageBrokerServiceConfig): Promise<void> {
        const { queuesOptions, exchangesOptions } = config

        if (this.initializingLock) {
            return await this.initializingLock
        }

        const tasks: Promise<unknown>[] = [this.setPublisher(), this.setAsserter(queuesOptions, exchangesOptions)]

        if (this.rabbitmqConfig.consumerEnabled !== false && queuesOptions.length > 0) {
            tasks.push(this.setListener(queuesOptions))
        }

        this.initializingLock = Promise.all(tasks).then(() =>
            this.logger.info(`RabbitMQ provider has been initialized by options`, { queuesOptions, exchangesOptions }),
        )

        await this.initializingLock

        this.emit('initialized')
    }

    async subscribe(queueName: QueueName, messageHandler: MessageHandler): Promise<boolean> {
        await this.listener?.listenQueue(queueName, messageHandler)

        return true
    }

    async unsubscribe(queueName: QueueName): Promise<void> {
        await this.listener?.cancelQueue(queueName)
    }

    async waitForInFlightMessages(timeoutMs: number): Promise<number> {
        return (await this.listener?.waitUntilIdle(timeoutMs)) ?? 0
    }

    async publish(
        message: QueueMessageData,
        exchangeName: string,
        routingKey: string = constants.DEFAULT_ROUTING_KEY,
        options?: PublishOptions,
    ): Promise<PublishingResult> {
        const { delay, publishTimeout = this.publishTimeout, throwOnPublishTimeout = this.throwOnPublishTimeout } = options || {}

        const headers = this.preparePublisherHeaders(delay)

        if (!this.publisher) {
            throw new Error(this.publisherIsNotInitializedErrorMsg)
        }

        return await this.publisher.publishToExchange(exchangeName, message, headers, routingKey, {
            ...options,
            publishTimeout,
            throwOnPublishTimeout,
        })
    }

    async publishExternalDirect<T>(
        message: QueueMessageData,
        exchangeName: string,
        routingKey: string = constants.DEFAULT_ROUTING_KEY,
        options?: PublishDirectMessageOptions,
    ): Promise<T> {
        const headers = this.preparePublisherHeaders()

        if (!this.publisher) {
            throw new Error(this.publisherIsNotInitializedErrorMsg)
        }

        const { publishTimeout = this.publishTimeout } = options || {}

        return await this.publisher.publishToExchangeDirect<T>(exchangeName, message, headers, routingKey, {
            ...options,
            publishTimeout,
        })
    }

    getStatus(): RabbitMQStatus {
        return {
            ...(this.listener ? { listener: this.listener.getStatus() } : {}),
            publisher: this.publisher?.getStatus() ?? ConnectionStatus.Down,
        }
    }

    async close(): Promise<void> {
        const connected = Object.values(this.connectionList).flatMap(({ connection }) =>
            connection?.getStatus() === ConnectionStatus.Connected ? [connection] : [],
        )

        await Promise.all(connected.map(async (connection) => await connection.closeConnection()))
    }

    async makeAMQPConnection(client: ConnectionClientType): Promise<AmqpConnection> {
        return new AmqpConnection(
            this.rabbitmqConfig.connection,
            this.logger,
            this.rabbitmqConfig.reconnectOptions,
            lodash.merge(
                {
                    clientProperties: {
                        connectionClientType: client,
                    },
                },
                this.rabbitmqConfig.socketOptions,
            ),
        )
    }

    async makeAMQPListener(queuesOptions: QueueOptions[]): Promise<AmqpListener> {
        const connection = await this.getConnection(ConnectionClientType.Listener)

        return new AmqpListener(connection, this.logger, this.rabbitMQMetricsService, queuesOptions, this.systemServiceName)
    }

    async makeAMQPAsserter(): Promise<AmqpAsserter> {
        const connection = await this.getConnection(ConnectionClientType.Asserter)

        return new AmqpAsserter(connection, this.logger, this.rabbitmqConfig.declareOptions)
    }

    async makeAMQPPublisher(): Promise<AmqpPublisher> {
        const connection = await this.getConnection(ConnectionClientType.Publisher)

        return new AmqpPublisher(connection, this.logger, this.rabbitMQMetricsService, this.systemServiceName, {
            publishTimeout: this.publishTimeout,
            directResponseTimeout: this.directResponseTimeout,
        })
    }

    private async setListener(queuesOptions: QueueOptions[]): Promise<AmqpListener> {
        if (!this.listener) {
            this.listener = await this.makeAMQPListener(queuesOptions)

            await this.listener?.init()
        }

        return this.listener
    }

    private async setAsserter(queuesOptions: QueueOptions[], exchangesOptions: ExchangeOptions[]): Promise<AmqpAsserter> {
        if (!this.asserter) {
            this.asserter = await this.makeAMQPAsserter()

            await this.asserter.init(exchangesOptions, queuesOptions)
        }

        return this.asserter
    }

    private async setPublisher(): Promise<AmqpPublisher> {
        if (!this.publisher) {
            this.publisher = await this.makeAMQPPublisher()

            await this.publisher?.init()
        }

        return this.publisher
    }

    private async getConnection(client: ConnectionClientType): Promise<AmqpConnection> {
        if (this.connectionList[client].lock) {
            return await this.connectionList[client].lock
        }

        const connection = await this.makeAMQPConnection(client)

        this.connectionList[client].connection = connection

        this.connectionList[client].lock = new Promise<AmqpConnection>((resolve: (c: AmqpConnection) => void) =>
            connection.connect().then(() => resolve(connection)),
        )

        return await this.connectionList[client].lock
    }

    private preparePublisherHeaders(delay?: number): MessageHeaders {
        const store = this.asyncLocalStorage?.getStore()
        const logData = store?.logData ?? {}
        const traceId = logData?.traceId ?? randomUUID()
        const serviceCode = logData?.serviceCode

        return {
            traceId,
            serviceCode,
            ...(delay ? { 'x-delay': delay } : {}),
        }
    }
}
