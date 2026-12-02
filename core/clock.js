'use strict';
// The model clock of a day: an "hour" lasts 120 model seconds, so a day passes in 48 minutes.
const HOUR = 120;
const DAY = HOUR * 24;
const hourOfDay = (t) => (t % DAY) / HOUR;

module.exports = Object.freeze({ HOUR, DAY, hourOfDay });
