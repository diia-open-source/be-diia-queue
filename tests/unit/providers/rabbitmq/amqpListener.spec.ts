import { EventEmitter } from 'node:events'
import { setTimeout } from 'node:timers/promises'

import { Channel, ConsumeMessage, Options } from 'amqplib'
import { Replies } from 'amqplib/properties'
import { describe, expect, onTestFinished } from 'vitest'
import { mock } from 'vitest-mock-extended'

import { AmqpConnection } from '@src/providers/rabbitmq/amqpConnection'
import { AmqpListener } from '@src/providers/rabbitmq/amqpListener'

import { makeMockRabbitMQMetricsService } from '@tests/mocks/services/metricsService'
import { logger } from '@tests/unit/mocks'

import { ConnectionStatus, QueueOptions } from '@interfaces/index'

import { Headers } from '../../../../src/interfaces/providers/rabbitmq'
import { getConsumeMessageMock, validMessage } from '../../../mocks/providers/rabbitmq/amqpListener'

const channelMock = {
    assertQueue: vi.fn(),
    prefetch: vi.fn(),
    publish: vi.fn(),
    bindQueue: vi.fn(),
    ack: vi.fn(),
    nack: vi.fn(),
    cancel: vi.fn(),
}

const sendMessageMock = vi.fn()
const systemServiceName = 'test-service-name'

class MockChannel extends EventEmitter {
    async assertQueue(...args: unknown[]): Promise<unknown> {
        return channelMock.assertQueue(...args)
    }

    async consume(queueName: string, onMessageCallback: CallableFunction): Promise<Replies.Consume> {
        sendMessageMock(onMessageCallback)

        return { consumerTag: queueName }
    }

    async prefetch(...args: unknown[]): Promise<unknown> {
        return channelMock.prefetch(...args)
    }

    async publish(...args: unknown[]): Promise<unknown> {
        return channelMock.publish(...args)
    }

    async bindQueue(...args: unknown[]): Promise<unknown> {
        return channelMock.bindQueue(...args)
    }

    async ack(...args: unknown[]): Promise<unknown> {
        return channelMock.ack(...args)
    }

    async nack(...args: unknown[]): Promise<unknown> {
        return channelMock.nack(...args)
    }

    async cancel(...args: unknown[]): Promise<unknown> {
        return channelMock.cancel(...args)
    }
}

const connectionMock = {
    createChannel: vi.fn(),
}

class Connection extends EventEmitter {
    async createChannel(): Promise<unknown> {
        return connectionMock.createChannel()
    }

    getStatus(): ConnectionStatus {
        return ConnectionStatus.Connected
    }
}

const makeMessage = (): ConsumeMessage => ({ ...validMessage, content: Buffer.from(JSON.stringify({ event: 'test-event' })) })

interface ListenerHarness {
    amqpListener: AmqpListener
    deliver: (message: ConsumeMessage) => Promise<unknown>
}

describe('AmqpListener', () => {
    const metricsService = makeMockRabbitMQMetricsService()

    const defaultQueueName = 'queueName'
    const defaultConsumerTag = 'consumerTag'
    const defaultQueueOptions: QueueOptions = {
        bindTo: [],
        name: defaultQueueName,
        consumerOptions: {
            prefetchCount: 1,
            consumerTag: defaultConsumerTag,
        },
    }
    const defaultQueuesOptions: QueueOptions[] = [defaultQueueOptions]

    const makeListener = (): ListenerHarness => {
        const callbacks: ((message: ConsumeMessage | null) => void | Promise<void>)[] = []
        const channel = mock<Channel>()

        channel.consume.mockImplementation(async (_queue, onMessage) => {
            callbacks.push(onMessage)

            return { consumerTag: defaultConsumerTag }
        })

        const amqpConnection = mock<AmqpConnection>()

        amqpConnection.getStatus.mockReturnValue(ConnectionStatus.Connected)
        amqpConnection.createChannel.mockResolvedValue(channel)

        const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)
        const deliver = async (message: ConsumeMessage): Promise<unknown> => await callbacks.at(-1)?.(message)

        return { amqpListener, deliver }
    }

    describe(`method ${AmqpListener.prototype.init.name}`, () => {
        it('should successfully initialize', async () => {
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)

            connectionMock.createChannel.mockResolvedValue(new MockChannel())

            await amqpListener.listenQueue(defaultQueueName, async () => {})
            await amqpListener.init()
            amqpConnection.emit('ready')
            await setTimeout()

            expect(channelMock.prefetch).toHaveBeenCalledWith(1)
        })
    })

    describe(`method: ${AmqpListener.prototype.listenQueue.name}`, () => {
        it('should successfully attach callback for queue listening', async () => {
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)

            connectionMock.createChannel.mockResolvedValue(new MockChannel())

            await amqpListener.listenQueue(defaultQueueName, async () => {})

            expect(channelMock.prefetch).toHaveBeenCalledWith(1)
        })
        it('should successfully attach callback for queue listening with consumer tag', async () => {
            // Arrange
            const channel = mock<Channel>()
            const amqpConnection = mock<AmqpConnection>()

            amqpConnection.createChannel.mockResolvedValue(channel)

            const spyConsume = channel.consume.mockResolvedValue({ consumerTag: defaultConsumerTag })

            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)

            // Act
            await amqpListener.listenQueue(defaultQueueName, async () => {})
            // Assert

            expect(spyConsume).toHaveBeenCalledWith(defaultQueueName, expect.any(Function), { consumerTag: defaultConsumerTag })
        })
    })

    describe(`method: ${AmqpListener.prototype.cancelQueue.name}`, () => {
        it('should successfully cancel queue consuming', async () => {
            // Arrange
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)

            connectionMock.createChannel.mockResolvedValue(new MockChannel())

            // Act
            await amqpListener.listenQueue(defaultQueueName, async () => {})
            await amqpListener.cancelQueue(defaultQueueName)

            // Assert
            const consumerTagName = defaultQueueName

            expect(channelMock.cancel).toHaveBeenCalledWith(consumerTagName)
        })
    })

    describe('method: `getStatus`', () => {
        it('should successfully get listener status', () => {
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, [], systemServiceName)

            connectionMock.createChannel.mockResolvedValue(new MockChannel())

            expect(amqpListener.getStatus()).toEqual(ConnectionStatus.Connected)
        })
    })

    describe('method: `waitUntilIdle`', () => {
        it('counts a message until its handler finishes', async () => {
            // Arrange
            const { amqpListener, deliver } = makeListener()
            const release = Promise.withResolvers<void>()

            await amqpListener.listenQueue(defaultQueueName, async () => await release.promise)
            const delivery = deliver(makeMessage())

            // Act
            const whileRunning = await amqpListener.waitUntilIdle(50)

            release.resolve()
            await delivery
            const afterFinish = await amqpListener.waitUntilIdle(50)

            // Assert
            expect(whileRunning).toBe(1)
            expect(afterFinish).toBe(0)
        })

        it('keeps counting a handler that acked but is still running', async () => {
            // Arrange
            const { amqpListener, deliver } = makeListener()
            const release = Promise.withResolvers<void>()

            await amqpListener.listenQueue(defaultQueueName, async (response) => {
                response.done()
                await release.promise
            })
            const delivery = deliver(makeMessage())

            onTestFinished(async () => {
                release.resolve()
                await delivery
            })

            // Act
            const result = await amqpListener.waitUntilIdle(50)

            // Assert
            expect(result).toBe(1)
        })

        it('returns the number still in flight when the timeout passes', async () => {
            // Arrange
            const { amqpListener, deliver } = makeListener()
            const release = Promise.withResolvers<void>()

            await amqpListener.listenQueue(defaultQueueName, async () => await release.promise)
            const deliveries = [deliver(makeMessage()), deliver(makeMessage())]

            onTestFinished(async () => {
                release.resolve()
                await Promise.all(deliveries)
            })

            // Act
            const result = await amqpListener.waitUntilIdle(50)

            // Assert
            expect(result).toBe(2)
        })

        it('does not count a message whose callback throws', async () => {
            // Arrange
            const { amqpListener, deliver } = makeListener()
            const error = new Error('callback failed')

            await amqpListener.listenQueue(defaultQueueName, async () => {
                throw error
            })

            // Act
            const delivery = deliver(makeMessage())

            // Assert
            await expect(delivery).rejects.toThrow(error)
            await expect(amqpListener.waitUntilIdle(50)).resolves.toBe(0)
        })

        it('resolves 0 immediately when nothing was delivered', async () => {
            // Arrange
            const { amqpListener } = makeListener()

            // Act
            const result = await amqpListener.waitUntilIdle(50)

            // Assert
            expect(result).toBe(0)
        })
    })

    describe('method: `onMessageCallback`', () => {
        it('should successfully handle message in case data exists', async () => {
            // Arrange
            const callback = vi.fn()
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)

            const data = { key: 'value' }
            const event = 'test-event'
            const message = {
                ...validMessage,
                content: Buffer.from(JSON.stringify({ event, key: 'value' })),
            }

            connectionMock.createChannel.mockResolvedValue(new MockChannel())
            callback.mockImplementationOnce((response) => {
                response.done(data)
            })
            sendMessageMock.mockImplementationOnce((onMessageCallback) => {
                onMessageCallback(message)
            })

            // Act
            await amqpListener.listenQueue(defaultQueueName, callback)

            // Assert
            const expectedPublishOptions: Options.Publish = {
                correlationId: message.properties.correlationId,
                mandatory: true,
                headers: {
                    [Headers.handledBy]: systemServiceName,
                    [Headers.event]: event,
                },
            }

            expect(channelMock.publish).toHaveBeenCalledWith(
                '',
                message.properties.replyTo,
                Buffer.from(JSON.stringify(data)),
                expectedPublishOptions,
            )
            expect(channelMock.ack).toHaveBeenCalledWith(message, false)
        })

        it('should publish a direct reply-to response without mandatory', async () => {
            // Arrange
            const callback = vi.fn()
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)
            const message = getConsumeMessageMock({ replyTo: 'amq.rabbitmq.reply-to.g2dkAAAB' })
            const data = { key: 'value' }

            connectionMock.createChannel.mockResolvedValue(new MockChannel())
            callback.mockImplementationOnce((response) => {
                response.done(data)
            })
            sendMessageMock.mockImplementationOnce((onMessageCallback) => {
                onMessageCallback(message)
            })

            // Act
            await amqpListener.listenQueue(defaultQueueName, callback)

            // Assert
            expect(channelMock.publish).toHaveBeenCalledWith('', message.properties.replyTo, Buffer.from(JSON.stringify(data)), {
                correlationId: message.properties.correlationId,
                headers: {
                    [Headers.handledBy]: systemServiceName,
                },
            })
        })

        it('should count an unrouted reply and collapse a direct reply-to routing key', async () => {
            // Arrange
            const collectUnroutedMessageMetric = vi.spyOn(metricsService, 'collectUnroutedMessageMetric')
            const channel = new MockChannel()
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)

            connectionMock.createChannel.mockResolvedValue(channel)

            await amqpListener.listenQueue(defaultQueueName, async () => {})

            // Act
            channel.emit('return', {
                content: Buffer.from(JSON.stringify({ key: 'value' })),
                fields: {
                    exchange: '',
                    routingKey: 'amq.rabbitmq.reply-to.g2dkAAAB',
                },
                properties: {
                    headers: {
                        [Headers.event]: 'test-event',
                    },
                },
            })

            // Assert
            expect(collectUnroutedMessageMetric).toHaveBeenCalledWith('default', 'test-event', 'amq.rabbitmq.reply-to')
        })

        it('should successfully handle message in case there is no data in message', async () => {
            // Arrange
            const callback = vi.fn()
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)

            connectionMock.createChannel.mockResolvedValue(new MockChannel())
            callback.mockImplementationOnce((response) => {
                response.done(null)
            })
            sendMessageMock.mockImplementationOnce((onMessageCallback) => {
                onMessageCallback(validMessage)
            })

            // Act
            await amqpListener.listenQueue(defaultQueueName, callback)

            // Assert
            expect(channelMock.publish).not.toHaveBeenCalledWith(
                '',
                validMessage.properties.replyTo,
                Buffer.from(JSON.stringify({ key: 'value' })),
                {
                    correlationId: validMessage.properties.correlationId,
                },
            )
            expect(channelMock.ack).toHaveBeenCalledWith(validMessage, false)
        })

        it('should successfully handle message and reject', async () => {
            const callback = vi.fn()
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)

            connectionMock.createChannel.mockResolvedValue(new MockChannel())
            callback.mockImplementationOnce((response) => {
                response.reject()
            })
            sendMessageMock.mockImplementationOnce((onMessageCallback) => {
                onMessageCallback(validMessage)
            })

            await amqpListener.listenQueue(defaultQueueName, callback)

            expect(channelMock.nack).toHaveBeenCalledWith(validMessage, false, true)
        })

        it('should fail to handle message in case content is not JSON', async () => {
            const callback = vi.fn()
            const messageWithInvalidContent = { ...validMessage, content: Buffer.from('invalid-json') }
            const amqpConnection = new Connection() as unknown as AmqpConnection
            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, defaultQueuesOptions, systemServiceName)

            connectionMock.createChannel.mockResolvedValue(new MockChannel())
            callback.mockImplementationOnce((response) => {
                response.reject()
            })
            sendMessageMock.mockImplementationOnce((onMessageCallback) => {
                onMessageCallback(messageWithInvalidContent)
            })

            await amqpListener.listenQueue(defaultQueueName, callback)

            expect(logger.error).toHaveBeenCalledWith('Error while parse message content', messageWithInvalidContent)
            expect(channelMock.ack).toHaveBeenCalledWith(messageWithInvalidContent, false)
        })
        it('should fail if max recreate channel tries is reached', async () => {
            // Arrange
            const callback = vi.fn()
            const amqpConnection = new Connection() as unknown as AmqpConnection

            const maxTries = 1
            const queueOptions: QueueOptions = {
                ...defaultQueueOptions,
                consumerOptions: {
                    ...defaultQueueOptions.consumerOptions,
                    recreateChannelOptions: {
                        maxTries,
                    },
                },
            }

            const amqpListener = new AmqpListener(amqpConnection, logger, metricsService, [queueOptions], systemServiceName)

            const channel = new MockChannel()

            connectionMock.createChannel.mockResolvedValue(channel)

            let error: unknown

            sendMessageMock.mockImplementationOnce(async (onMessageCallback) => {
                try {
                    await onMessageCallback(null)
                } catch (err) {
                    error = err
                }
            })

            // Act
            await amqpListener.listenQueue(defaultQueueName, callback)

            // Assert
            expect(String(error as Error)).toEqual(
                `Error: Max recreate channel tries reached [${maxTries}] for queue [${queueOptions.name}]`,
            )
        })
    })
})
