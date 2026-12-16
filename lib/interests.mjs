/**
 * Waitlist interest values. The API, the MCP tool and the form use the homepage labels; the older values are still
 * accepted. Storage keeps the older values, because the waitlist table's check constraint was written for them.
 */
export const INTEREST_VALUES = Object.freeze(['Personal project', 'Business budget', 'Providing capacity']);

/** Older API value to the value that replaced it. */
export const LEGACY_INTERESTS = Object.freeze({ 'Individual trading': 'Personal project', 'Business hedging': 'Business budget', Partnership: 'Providing capacity' });

/** Every value a request may send, the empty string meaning no preference. */
export const ACCEPTED_INTERESTS = Object.freeze(['', ...INTEREST_VALUES, ...Object.keys(LEGACY_INTERESTS)]);

const STORED = Object.freeze(Object.fromEntries(Object.entries(LEGACY_INTERESTS).map(([legacy, current]) => [current, legacy])));

/** The current value for any accepted value, or '' for none. */
export const currentInterest = value => LEGACY_INTERESTS[value] ?? (INTEREST_VALUES.includes(value) ? value : '');

/** The value saved in the waitlist table for any accepted value, or '' for none. */
export const storedInterest = value => STORED[currentInterest(value)] ?? '';
