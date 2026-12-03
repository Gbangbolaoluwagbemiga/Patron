/**
 * The Concordium identity layer, as one import.
 *
 * Escrow stays on Arc — a contract must custody the money for Patron's
 * one-way key to mean anything, and Concordium contracts cannot hold PLTs.
 * This module answers the question Arc cannot: is a verified human behind
 * this contractor, and can they be found if a payout turns out to be fraud?
 */
export * from "./registry.js";
export * from "./proof.js";
