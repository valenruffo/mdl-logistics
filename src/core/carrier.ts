/**
 * The carrier names of MVP 01 (plan §4b, S8).
 *
 * They live in a **leaf module on purpose**: three different processes need
 * these strings — the CLI gates (which hash the approved payload), the local UI
 * (which prints them in the preview) and the browser page object (which selects
 * the radio with that accessible name). Getting a string must not cost the
 * browser stack, so this file imports nothing at all.
 *
 * Never substitute another carrier silently: choosing a different service is a
 * product decision and, at that point, a wrong shipment (R12).
 */
export const CARRIER_NAME = 'Andreani a domicilio';

/** The carrier card approved for sucursal (S8), matched by accessible name. */
export const SUCURSAL_CARRIER_NAME = 'Andreani a sucursal';
