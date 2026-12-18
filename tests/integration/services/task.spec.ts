import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { setTimeout } from 'node:timers/promises'

import { afterAll, expect, onTestFinished } from 'vitest'

import { DiiaLogger } from '@diia-inhouse/diia-logger'
import { ApiError, ErrorType } from '@diia-inhouse/errors'
import { HttpStatusCode, LogLevel } from '@diia-inhouse/types'
import { AppValidator } from '@diia-inhouse/validators'

import constants from '@src/constants'
import { QueueConnectionType, QueueContext, QueueTypes } from '@src/interfaces'
import { EventMessageHandler, EventMessageValidator, Queue, Task } from '@src/services'

import { getConfig, getRabbitMQConfig, getServiceRulesConfig } from '@mocks/config'
import { makeMockMetricsService } from '@mocks/services/metricsService'
import { TestTaskListener } from '@mocks/tasks'

import { ExchangeOptions, ExchangeType, QueueOptions } from '@interfaces/messageBrokerServiceConfig'

describe('Delayed task', () => {
    const hostname = 'hostname'
    const serviceName = 'testServiceName'
    const systemServiceName = 'testSystemServiceName'

    const metricsService = makeMockMetricsService()
    const asyncLocalStorage = new AsyncLocalStorage<QueueContext>()
    const logger = new DiiaLogger({ logLevel: LogLevel.DEBUG }, asyncLocalStorage)
    const validator = new AppValidator()
    const eventMessageValidator = new EventMessageValidator(validator)
    const eventMessageHandler = new EventMessageHandler(eventMessageValidator, asyncLocalStorage, logger, systemServiceName, metricsService)
    const receivingEvent = 'receiveMessage'
    const eventEmitter = new EventEmitter()

    const defaultConfig = getConfig({ assertQueues: true, assertExchanges: true })

    afterAll(() => {
        eventEmitter.removeAllListeners(receivingEvent)
    })

    it('should be handled after delay', async () => {
        // Assert
        const queue = new Queue(systemServiceName, metricsService, defaultConfig, asyncLocalStorage, logger)
        const queueProvider = queue.makeInternalRabbitMQProvider('task')

        const testListener = new TestTaskListener('DelayedTask')

        const spiedHandler = vi.spyOn(testListener, 'handler').mockImplementation(async () => {
            eventEmitter.emit(receivingEvent)
        })

        const task = new Task(serviceName, systemServiceName, queueProvider, [testListener], eventMessageHandler, logger, hostname)

        await task.onInit()
        const delay = 500

        const publishingTime: number = Date.now()

        const receivingPromise = new Promise<number>((resolve) =>
            eventEmitter.once(receivingEvent, () => {
                resolve(Date.now())
            }),
        )

        // Act
        await task.publish(testListener.name, { text: '+++' }, delay)

        const receivingTime = await receivingPromise

        // Arrange
        expect(spiedHandler).toHaveBeenCalledOnce()

        expect(receivingTime - publishingTime >= delay).toBe(true)
    })

    it('should deliver a delayed task published by an instance with consumers disabled', async () => {
        // Arrange
        const taskName = 'TaskFromInstanceWithoutConsumers'
        const declareOptions = { assertQueues: true, assertExchanges: true }

        const consumingQueue = new Queue(systemServiceName, metricsService, defaultConfig, asyncLocalStorage, logger)
        const consumingListener = new TestTaskListener(taskName)

        const spiedHandler = vi.spyOn(consumingListener, 'handler').mockImplementation(async () => {
            eventEmitter.emit(receivingEvent)
        })

        const consumingTask = new Task(
            serviceName,
            systemServiceName,
            consumingQueue.makeInternalRabbitMQProvider('task'),
            [consumingListener],
            eventMessageHandler,
            logger,
            hostname,
        )

        const publishingQueue = new Queue(
            systemServiceName,
            metricsService,
            {
                serviceRulesConfig: getServiceRulesConfig(),
                [QueueConnectionType.Internal]: { ...getRabbitMQConfig(declareOptions), consumerEnabled: false },
            },
            asyncLocalStorage,
            logger,
        )

        const publishingTask = new Task(
            serviceName,
            systemServiceName,
            publishingQueue.makeInternalRabbitMQProvider('task'),
            [new TestTaskListener(taskName)],
            eventMessageHandler,
            logger,
            hostname,
        )

        await consumingTask.onInit()
        await publishingTask.onInit()

        const receivingPromise = new Promise<void>((resolve) => eventEmitter.once(receivingEvent, resolve))

        // Act
        await publishingTask.publish(taskName, { text: '+++' }, 100)
        await receivingPromise

        // Assert
        expect(spiedHandler).toHaveBeenCalledExactlyOnceWith({ text: '+++' }, expect.anything())
    })

    it('should fail to publish if isDelayed option is not specified', async () => {
        // Assert
        const queue = new Queue(systemServiceName, metricsService, defaultConfig, asyncLocalStorage, logger)

        const queueProvider = queue.makeInternalRabbitMQProvider('task')

        const testListener = new TestTaskListener('NotDelayedTask', false)

        const task = new Task(serviceName, systemServiceName, queueProvider, [testListener], eventMessageHandler, logger, hostname)

        // Act
        await task.onInit()
        const publishingPromise = task.publish(testListener.name, {}, 1)

        // Arrange
        await expect(publishingPromise).rejects.toThrow('Delay option could be used only with delayed tasks')
    })

    it('should handle message with relative configs', async () => {
        // Assert
        const queueName = 'TestQueue'
        const exchangeName = 'TextExchange'

        const queue = new Queue(systemServiceName, metricsService, defaultConfig, asyncLocalStorage, logger)

        const queueProvider = queue.makeInternalRabbitMQProvider('task')

        const exchangesOptions: ExchangeOptions[] = [
            {
                declare: true,
                name: exchangeName,
                type: ExchangeType.Direct,
            },
        ]
        const queueOptions: QueueOptions = {
            name: queueName,
            declare: true,
            type: QueueTypes.Quorum,
            options: {
                durable: true,
            },
            bindTo: [
                {
                    bind: true,
                    exchangeName,
                    routingKey: constants.DEFAULT_ROUTING_KEY,
                },
            ],
        }

        vi.spyOn(queueProvider, 'getMessageBrokerServiceConfig').mockReturnValue({
            exchangesOptions,
            queuesOptions: [queueOptions],
        })

        const testListener = new TestTaskListener('SpecialTask', false, [queueName])

        const spiedHandler = vi.spyOn(testListener, 'handler').mockImplementation(async () => {
            eventEmitter.emit(receivingEvent)
        })

        const task = new Task(serviceName, systemServiceName, queueProvider, [testListener], eventMessageHandler, logger, hostname)

        await task.onInit()

        const receivingPromise = new Promise<number>((resolve) => eventEmitter.once(receivingEvent, resolve))

        // Act
        await task.publish(testListener.name, { text: '+++' })
        await receivingPromise

        // Assert
        expect(spiedHandler).toHaveBeenCalledOnce()
    })

    it.each([
        {
            outcome: 'handler resolves',
            taskName: 'SucceedingTask',
            payload: { text: 'valid' },
            handler: async (): Promise<void> => {},
            expectedResult: { status: 'successful' },
        },
        {
            outcome: 'handler throws',
            taskName: 'FailingTask',
            payload: { text: 'valid' },
            handler: async (): Promise<void> => {
                throw new ApiError('Task failed', HttpStatusCode.BAD_REQUEST, {}, undefined, ErrorType.Operated)
            },
            expectedResult: { status: 'failed', errorType: 'operated' },
        },
        {
            outcome: 'payload is invalid',
            taskName: 'InvalidPayloadTask',
            payload: { text: 42 },
            handler: async (): Promise<void> => {},
            expectedResult: { status: 'failed', errorType: 'unoperated' },
        },
    ])('should record $expectedResult.status response metric when $outcome', async ({ taskName, payload, handler, expectedResult }) => {
        // Arrange
        const queueName = `TestQueue-${taskName}`
        const exchangeName = `TestExchange-${taskName}`

        const queue = new Queue(systemServiceName, metricsService, defaultConfig, asyncLocalStorage, logger)

        const queueProvider = queue.makeInternalRabbitMQProvider('task')

        vi.spyOn(queueProvider, 'getMessageBrokerServiceConfig').mockReturnValue({
            exchangesOptions: [{ declare: true, name: exchangeName, type: ExchangeType.Direct }],
            queuesOptions: [
                {
                    name: queueName,
                    declare: true,
                    type: QueueTypes.Quorum,
                    options: { durable: true },
                    bindTo: [{ bind: true, exchangeName, routingKey: constants.DEFAULT_ROUTING_KEY }],
                },
            ],
        })

        const testListener = new TestTaskListener(taskName, false, [queueName])

        vi.spyOn(testListener, 'handler').mockImplementation(handler)

        const observeResponseLatency = vi.spyOn(metricsService.responseTotalTimerMetric, 'observeSeconds')

        const task = new Task(serviceName, systemServiceName, queueProvider, [testListener], eventMessageHandler, logger, hostname)

        await task.onInit()

        // Act
        await task.publish(testListener.name, payload)

        // Assert
        await vi.waitFor(() =>
            expect(observeResponseLatency).toHaveBeenCalledWith(
                {
                    route: `TasksQueueTestServiceName[${taskName}]`,
                    source: systemServiceName,
                    destination: systemServiceName,
                    mechanism: 'rabbitmq',
                    ...expectedResult,
                },
                expect.any(BigInt),
            ),
        )
    })

    it('with useApplicationHooks, does not consume before onApplicationReady', async () => {
        // Arrange
        const taskName = `HookedTask${randomUUID()}`
        const queue = new Queue(systemServiceName, metricsService, defaultConfig, asyncLocalStorage, logger)
        const testListener = new TestTaskListener(taskName)
        const spiedHandler = vi.spyOn(testListener, 'handler').mockImplementation(async () => {
            eventEmitter.emit(receivingEvent)
        })

        const task = new Task(
            serviceName,
            systemServiceName,
            queue.makeInternalRabbitMQProvider('task'),
            [testListener],
            eventMessageHandler,
            logger,
            hostname,
            true,
        )

        await task.onInit()
        onTestFinished(async () => {
            await task.onBeforeApplicationShutdown()
            await task.onDestroy()
        })

        // Act
        await task.publish(taskName, { text: '+++' })
        await setTimeout(500)

        // Assert
        expect(spiedHandler).not.toHaveBeenCalled()

        // Act
        const receivingPromise = new Promise<void>((resolve) => eventEmitter.once(receivingEvent, resolve))

        await task.onApplicationReady()
        await receivingPromise

        // Assert
        expect(spiedHandler).toHaveBeenCalledOnce()
    })

    it('with useApplicationHooks, onBeforeApplicationShutdown waits for an in-flight handler', async () => {
        // Arrange
        const taskName = `DrainingTask${randomUUID()}`
        const queue = new Queue(systemServiceName, metricsService, defaultConfig, asyncLocalStorage, logger)
        const testListener = new TestTaskListener(taskName)
        const release = Promise.withResolvers<void>()
        const entered = Promise.withResolvers<void>()

        vi.spyOn(testListener, 'handler').mockImplementation(async () => {
            entered.resolve()
            await release.promise
        })

        const task = new Task(
            serviceName,
            systemServiceName,
            queue.makeInternalRabbitMQProvider('task'),
            [testListener],
            eventMessageHandler,
            logger,
            hostname,
            true,
        )

        await task.onInit()
        onTestFinished(async () => {
            release.resolve()
            await task.onDestroy()
        })
        await task.onApplicationReady()
        await task.publish(taskName, { text: '+++' })
        await entered.promise

        // Act
        let stopped = false
        const stopping = task.onBeforeApplicationShutdown().then(() => {
            stopped = true

            return stopped
        })

        await setTimeout(200)

        // Assert
        expect(stopped).toBe(false)

        release.resolve()
        await expect(stopping).resolves.toBe(true)
        expect(stopped).toBe(true)
    })
})
