import express from "express";
import cors from "cors";
import { z } from "zod";
import { createErrorHandler, createLogger, requestIdMiddleware } from "@bhookbox/shared-utils";
import type { SearchRecoService } from "./services/searchRecoService";

const logger = createLogger("search-reco-service");

export function createSearchRecoApp(service: SearchRecoService) {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "search-reco-service" });
  });

  const searchRouter = express.Router();

  searchRouter.get("/menus", async (req, res, next) => {
    try {
      const page = await service.searchMenus({
        q: typeof req.query.q === "string" ? req.query.q : undefined,
        city: typeof req.query.city === "string" ? req.query.city : undefined,
        cuisine: typeof req.query.cuisine === "string" ? req.query.cuisine : undefined,
        dietaryTag: typeof req.query.dietaryTag === "string" ? req.query.dietaryTag : undefined,
        maxPriceMinor: req.query.maxPriceMinor ? Number(req.query.maxPriceMinor) : undefined,
        lat: req.query.lat !== undefined ? Number(req.query.lat) : undefined,
        lon: req.query.lon !== undefined ? Number(req.query.lon) : undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 20,
      });
      res.json({ success: true, ...page });
    } catch (err) {
      next(err);
    }
  });

  searchRouter.get("/autocomplete", async (req, res, next) => {
    try {
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const limit = req.query.limit ? Number(req.query.limit) : 5;
      const suggestions = await service.autocomplete(q, limit);
      res.json({ success: true, suggestions });
    } catch (err) {
      next(err);
    }
  });

  searchRouter.get("/semantic", async (req, res, next) => {
    try {
      const q = z.string().min(2).parse(req.query.q);
      const hits = await service.semanticSearch({
        q,
        city: typeof req.query.city === "string" ? req.query.city : undefined,
        dietaryTag: typeof req.query.dietaryTag === "string" ? req.query.dietaryTag : undefined,
        maxPriceMinor: req.query.maxPriceMinor ? Number(req.query.maxPriceMinor) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 6,
      });
      res.json({ success: true, items: hits });
    } catch (err) {
      next(err);
    }
  });

  const recoRouter = express.Router();

  recoRouter.get("/similar/:menuId", async (req, res, next) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 4;
      const items = await service.findSimilarDishes(req.params.menuId, limit);
      res.json({ success: true, items });
    } catch (err) {
      next(err);
    }
  });

  app.use("/api/v2/search", searchRouter);
  app.use("/api/v2/recommendations", recoRouter);
  app.use(createErrorHandler(logger));
  return app;
}
