// SPDX-License-Identifier: GPL-3.0-or-later
// 两个交错请求。前十一行不在时间范围内。
export const lines = [
  ...Array.from({ length: 11 }, (_, i) => "10:13:01.000 INFO [main] [boot] start " + i),
  "10:14:21.104 INFO [exec-3] [t-1042] OrderExportController - 开始导出订单 user=lin@example.com",
  "10:14:21.108 INFO [exec-7] [t-1048] OrderController - 查询订单列表 status=PENDING",
  "10:14:21.118 DEBUG [exec-3] [t-1042] ==> Preparing: select id from orders where status = ? and amount >= ?",
  "10:14:21.119 DEBUG [exec-3] [t-1042] ==> Parameters: PAID(String), 120.00(BigDecimal)",
  "10:14:21.131 DEBUG [exec-7] [t-1048] ==> Preparing: select id from orders where status = ?",
  "10:14:21.132 DEBUG [exec-7] [t-1048] ==> Parameters: PENDING(String)",
  "10:14:21.402 ERROR [exec-3] [t-1042] ExportService - 导出失败 (user=lin@example.com)",
  "java.lang.IllegalStateException: 财务对账列 amount_tax 缺失",
  "    at com.example.order.ExportService.buildRow(ExportService.java:84)",
  "    at com.example.order.OrderExportController.export(OrderExportController.java:42)",
  "        ... 12 common frames omitted",
  "10:14:21.409 INFO [exec-3] [t-1042] OrderExportController - 请求结束 status=500 cost=305ms",
  "10:14:21.412 INFO [exec-7] [t-1048] OrderController - 请求结束 status=200",
];
