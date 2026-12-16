import amqp, { type Channel, type ChannelModel } from "amqplib";
import { EXCHANGES } from "@bhookbox/shared-events";
import { createLogger } from "@bhookbox/shared-utils";
import type { CatalogEventPublisher } from "../store/types";

const logger = createLogger("catalog-rmq");

export class RabbitCatalogPublisher implements CatalogEventPublisher {
  private connection: ChannelModel | null = null;
  private channel: Channel | null = null;

  constructor(private readonly url: string) {}

  async connect(): Promise<void> {
    this.connection = await amqp.connect(this.url);
    this.connection.on("error", (err) => logger.warn("RabbitMQ connection error", { error: String(err) }));
    this.channel = await this.connection.createChannel();
    await this.channel.assertExchange(EXCHANGES.EVENTS, "topic", { durable: true });
    logger.info("Connected to RabbitMQ exchange", { exchange: EXCHANGES.EVENTS });
  }

  async publish(routingKey: string, payload: unknown): Promise<void> {
    if (!this.channel) return;
    const buffer = Buffer.from(JSON.stringify(payload), "utf8");
    this.channel.publish(EXCHANGES.EVENTS, routingKey, buffer, {
      persistent: true,
      contentType: "application/json",
    });
  }

  async close(): Promise<void> {
    await this.channel?.close();
    await this.connection?.close();
  }
}
