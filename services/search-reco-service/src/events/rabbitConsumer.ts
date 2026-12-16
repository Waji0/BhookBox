import amqp, { type Channel, type ChannelModel } from "amqplib";
import { EXCHANGES, QUEUES } from "@bhookbox/shared-events";
import { createLogger } from "@bhookbox/shared-utils";
import type { SearchRecoService } from "../services/searchRecoService";

const logger = createLogger("search-rmq-consumer");

export class RabbitCatalogConsumer {
  private connection: ChannelModel | null = null;
  private channel: Channel | null = null;

  constructor(
    private readonly url: string,
    private readonly searchRecoService: SearchRecoService
  ) {}

  async start(): Promise<void> {
    this.connection = await amqp.connect(this.url);
    this.connection.on("error", (err) => logger.warn("RabbitMQ connection error", { error: String(err) }));
    this.channel = await this.connection.createChannel();
    await this.channel.assertExchange(EXCHANGES.EVENTS, "topic", { durable: true });
    await this.channel.assertQueue(QUEUES.SEARCH_CATALOG_SYNC, {
      durable: true,
      arguments: {
        "x-dead-letter-exchange": EXCHANGES.DLX,
        "x-dead-letter-routing-key": "dlq.search.catalog-sync",
      },
    });
    await this.channel.bindQueue(QUEUES.SEARCH_CATALOG_SYNC, EXCHANGES.EVENTS, "catalog.#");
    await this.channel.prefetch(10);

    await this.channel.consume(QUEUES.SEARCH_CATALOG_SYNC, async (msg) => {
      if (!msg || !this.channel) return;
      try {
        const routingKey = msg.fields.routingKey;
        const envelope = JSON.parse(msg.content.toString("utf8"));
        await this.searchRecoService.handleCatalogEvent(routingKey, envelope);
        this.channel.ack(msg);
      } catch (err) {
        logger.error("Failed to project catalog event; routing to DLQ", {
          routingKey: msg.fields.routingKey,
          error: err instanceof Error ? err.message : String(err),
        });
        // Reject without requeue -> sends message to bhookbox.dlx / q.dlq.all
        this.channel.nack(msg, false, false);
      }
    });

    logger.info("Consuming CQRS catalog sync events", { queue: QUEUES.SEARCH_CATALOG_SYNC });
  }

  async close(): Promise<void> {
    await this.channel?.close();
    await this.connection?.close();
  }
}
