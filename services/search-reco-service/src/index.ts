import path from "path";
import dotenv from "dotenv";
import { Client as ElasticClient } from "@elastic/elasticsearch";
import { QdrantClient } from "@qdrant/js-client-rest";
import { createLogger } from "@bhookbox/shared-utils";
import { LocalTransformerEmbedder } from "./ai/embedder";
import { ElasticsearchEngine } from "./engines/elasticsearchEngine";
import { QdrantEngine } from "./engines/qdrantEngine";
import { SearchRecoService } from "./services/searchRecoService";
import { RabbitCatalogConsumer } from "./events/rabbitConsumer";
import { createSearchRecoApp } from "./app";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const logger = createLogger("search-reco-service");
const PORT = Number(process.env.SEARCH_SERVICE_PORT ?? 4006);

async function bootstrap() {
  const esClient = new ElasticClient({
    node: process.env.ELASTICSEARCH_URL ?? "http://localhost:9200",
  });
  const qdrantClient = new QdrantClient({
    url: process.env.QDRANT_URL ?? "http://localhost:6333",
  });

  const searchEngine = new ElasticsearchEngine(esClient);
  const vectorEngine = new QdrantEngine(qdrantClient);
  const embedder = new LocalTransformerEmbedder();

  const service = new SearchRecoService(searchEngine, vectorEngine, embedder);
  await service.init();
  logger.info("Elasticsearch menus_v2 & Qdrant bhookbox_menus ready");

  const consumer = new RabbitCatalogConsumer(
    process.env.RABBITMQ_URL ?? "amqp://bhookbox:bhookbox_dev_pass@localhost:5672",
    service
  );
  await consumer.start();

  const app = createSearchRecoApp(service);
  app.listen(PORT, () => {
    logger.info("Search & AI Reco HTTP server listening", { port: PORT });
  });
}

bootstrap().catch((err) => {
  logger.error("Failed to start search-reco-service", { error: String(err) });
  process.exit(1);
});
