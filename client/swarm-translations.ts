import { defineTranslations } from "@getpaseo/plugin/client";
import en from "./locales/swarm.en.json";
import zhCN from "./locales/swarm.zh-CN.json";

export const swarmMessages = defineTranslations({
  resources: {
    en,
    "zh-CN": zhCN,
  },
});
