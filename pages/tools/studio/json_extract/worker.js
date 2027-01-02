// SPDX-License-Identifier: GPL-3.0-or-later
import { calculate } from "./extract.js";
self.onmessage = ({ data }) => self.postMessage(calculate(data));
