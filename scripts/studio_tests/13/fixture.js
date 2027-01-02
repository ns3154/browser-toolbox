// SPDX-License-Identifier: GPL-3.0-or-later
import { lines } from "../12/fixture.js";

export const pair = lines.slice(13, 15).join("\n");
export const sql = "select id from orders where status = 'PAID' and amount >= 120.00";
export const complex =
  "Preparing: update orders set buyer = ?, tag = 'vip?', paid = ?, paid_at = ?, memo = ? where id = ? /* 核对? */\nParameters: O'Neil(String), true(Boolean), 2027-01-01(Date), null, 1042(Long)";
export const expected =
  "update orders set buyer = 'O''Neil', tag = 'vip?', paid = true, paid_at = '2027-01-01', memo = null where id = 1042 /* 核对? */";
export const mixed = pair + "\n" + pair.replace(", 120.00(BigDecimal)", "");
export const ambiguous = [
  ...Array(41).fill("INFO"),
  "10:15:02.110 [exec-3] Preparing: select id from orders where status = ?",
  "10:15:02.112 [exec-7] Parameters: REFUND(String)",
  "INFO",
  "10:15:02.114 [exec-3] Parameters: PAID(String)",
].join("\n");
