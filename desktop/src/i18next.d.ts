import { dict } from "./i18nMessages";

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: {
      translation: typeof dict.ja;
    };
    interpolationPrefix: "{";
    interpolationSuffix: "}";
    strictInterpolationChecks: true;
  }
}
