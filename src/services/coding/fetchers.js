// Platform → stats fetcher. Shared by the on-demand controller and the 24h background sync.
const { fetchLeetCodeStats } = require("./leetcode.service");
const { fetchCodeChefStats } = require("./codechef.service");
const { fetchHackerRankStats } = require("./hackerrank.service");
const { fetchGfgStats } = require("./gfg.service");

const PLATFORM_TO_FETCHER = {
  leetcode: fetchLeetCodeStats,
  codechef: fetchCodeChefStats,
  hackerrank: fetchHackerRankStats,
  gfg: fetchGfgStats,
};

module.exports = { PLATFORM_TO_FETCHER };
