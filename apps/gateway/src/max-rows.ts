/**
 * The most rows one read hands a tool. Every source follows its own paging up to this, so a tool's
 * list() gets the whole table, not the first page; past it, the read says it was cut short
 * (`truncated`) rather than quietly dropping rows.
 */
export const MAX_ROWS = 10_000;
