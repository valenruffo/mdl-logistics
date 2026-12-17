import type { WarningCode } from "../../../src/core/types";

/** Warning codes the parser can emit. Typed as a record so a new code fails the build here. */
export const WARNING_MESSAGES_ES: Record<
  WarningCode,
  (message: string) => string
> = {
  "neighborhood-differs-from-city": (message) => {
    // The parser message embeds both values: "Barrio" ("X") differs from "Ciudad" ("Y").
    const match = /\("([\s\S]*)"\) differs from "[^"]*" \("([\s\S]*)"\)/.exec(message);
    if (match === null) {
      return "El barrio es distinto de la ciudad. Se usó el barrio que escribió la clienta: revisá que los dos datos estén bien.";
    }
    return `El barrio («${match[1]}») es distinto de la ciudad («${match[2]}»). Se usó el barrio que escribió la clienta: revisá que los dos datos estén bien.`;
  },
};

/** Plain-Spanish text for a parser warning; unknown codes get a generic sentence. */
export function warningMessageEs(warning: {
  code: string;
  message: string;
}): string {
  const known = (
    WARNING_MESSAGES_ES as Record<string, ((m: string) => string) | undefined>
  )[warning.code];
  if (known !== undefined) return known(warning.message);
  return `Hay un dato para revisar: ${warning.message}`;
}
