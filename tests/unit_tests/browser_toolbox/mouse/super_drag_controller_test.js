import "../../test_helper.js";
import * as jsdom from "jsdom";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../../content_scripts/mouse/path_sampler.js";
import "../../../../content_scripts/mouse/direction_quantizer.js";
import "../../../../content_scripts/mouse/gesture_session.js";
import "../../../../content_scripts/mouse/gesture_recognizer.js";
import "../../../../content_scripts/mouse/drag_context_classifier.js";
import "../../../../content_scripts/mouse/super_drag_controller.js";
import "../../../../background_scripts/browser_toolbox/commands/command_registry_adapter.js";

context("Super drag controller", () => {
  should("classify and complete a link drag", () => {
    const doc =
      new jsdom.JSDOM("<a id='link' href='https://example.com'>Example</a>").window.document;
    const controller = new BrowserToolboxSuperDragController({
      enabled: true,
      nativeBypassModifier: "Alt",
      bindings: [{ context: "LINK", pattern: ["R"], commandName: "goForward" }],
    });
    const target = doc.querySelector("#link");
    const event = { button: 0, altKey: false, clientX: 0, clientY: 0, target };
    assert.isTrue(controller.pointerDown(event, "", null));
    controller.pointerMove({ clientX: 24, clientY: 0 });
    const result = controller.pointerUp();
    assert.isTrue(result.active);
    assert.equal("LINK", result.context.type);
    assert.equal("goForward", result.binding.commandName);

    const invocation = BrowserToolboxCommandInvocation.createInvocation(
      result.binding.commandName,
      {},
      { type: "superDrag" },
      result.context,
    );
    const validation = BrowserToolboxCommandInvocation.validateInvocation(
      invocation,
      BrowserToolboxCommandRegistry,
    );
    assert.isTrue(validation.ok);
  });

  should("preserve native input and cancellation paths", () => {
    const doc =
      new jsdom.JSDOM("<input id='input'><a id='link' href='https://example.com'>Link</a>").window
        .document;
    const link = doc.querySelector("#link");
    const input = doc.querySelector("#input");
    const event = { button: 0, altKey: false, clientX: 0, clientY: 0, target: link };
    const controller = new BrowserToolboxSuperDragController({ enabled: false });
    assert.isFalse(controller.pointerDown(event, "", null));
    controller.updateSettings({ enabled: true, nativeBypassModifier: "Alt", bindings: [] });
    assert.isFalse(controller.pointerDown({ ...event, button: 2 }, "", null));
    assert.isFalse(controller.pointerDown({ ...event, altKey: true }, "", null));
    assert.isFalse(controller.pointerDown({ ...event, target: input }, "", null));
    assert.isTrue(controller.pointerDown(event, "", null));
    controller.cancel();
    assert.equal(null, controller.pointerMove({ clientX: 20, clientY: 0 }));
    assert.equal(null, controller.pointerUp());
    assert.isFalse(controller.pointerDown({ ...event, target: input }, "", { files: [{}] }));
  });

  should("honor each configured native drag bypass modifier", () => {
    const doc = new jsdom.JSDOM("<a id='link' href='https://example.com'>Link</a>").window.document;
    const target = doc.querySelector("#link");
    const controller = new BrowserToolboxSuperDragController({ enabled: true, bindings: [] });
    const modifierFlags = {
      Alt: "altKey",
      Control: "ctrlKey",
      Meta: "metaKey",
      Shift: "shiftKey",
    };
    for (const [nativeBypassModifier, flag] of Object.entries(modifierFlags)) {
      controller.updateSettings({ enabled: true, nativeBypassModifier, bindings: [] });
      assert.isFalse(
        controller.pointerDown(
          {
            button: 0,
            clientX: 0,
            clientY: 0,
            target,
            [flag]: true,
          },
          "",
          null,
        ),
        nativeBypassModifier,
      );
    }
  });

  should("leave resize cursors and native resize corners to the page", () => {
    const doc = new jsdom.JSDOM(`
      <div id="handle" style="cursor: col-resize">column</div>
      <a id="resize-link" href="https://example.com" style="cursor: ew-resize">link</a>
      <div id="box" style="resize: both; overflow: auto"><span>text</span></div>
      <div id="rtl" style="resize: horizontal; overflow: auto; direction: rtl">text</div>
      <div id="bordered" style="resize: both; overflow: auto; border: 12px solid">text</div>
    `).window.document;
    const controller = new BrowserToolboxSuperDragController({ enabled: true, bindings: [] });
    const event = { button: 0, clientX: 100, clientY: 100 };
    const box = doc.querySelector("#box");
    const rtl = doc.querySelector("#rtl");
    const bordered = doc.querySelector("#bordered");
    const rectangle = { left: 100, right: 300, top: 100, bottom: 200 };
    box.getBoundingClientRect = () => rectangle;
    rtl.getBoundingClientRect = () => rectangle;
    bordered.getBoundingClientRect = () => rectangle;
    assert.isFalse(
      controller.pointerDown({ ...event, target: doc.querySelector("#handle") }, "text"),
    );
    assert.isFalse(
      controller.pointerDown({ ...event, target: doc.querySelector("#resize-link") }, ""),
    );
    assert.isFalse(
      controller.pointerDown({ ...event, target: box, clientX: 296, clientY: 196 }, "text"),
    );
    assert.isFalse(
      controller.pointerDown({ ...event, target: rtl, clientX: 104, clientY: 196 }, "text"),
    );
    assert.isFalse(
      controller.pointerDown({ ...event, target: bordered, clientX: 280, clientY: 180 }, "text"),
    );
    assert.isTrue(
      controller.pointerDown({ ...event, target: box, clientX: 200, clientY: 150 }, "text"),
    );
    controller.cancel();
  });

  should("yield zoomed or pannable images and default-prevented pointerdown to the page", () => {
    const dom = new jsdom.JSDOM(`
      <img id="normal" src="https://example.com/normal.png" style="cursor: zoom-in">
      <img id="grab" src="https://example.com/grab.png" style="cursor: grab">
      <img id="zoomed" src="https://example.com/zoomed.png" style="transform: scale(1.6)">
      <div style="touch-action: none"><img id="touch" src="https://example.com/touch.png"></div>
    `);
    const doc = dom.window.document;
    const touchWrap = doc.querySelector("#touch").parentElement;
    const baseGetComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    dom.window.getComputedStyle = (element) => {
      if (element === touchWrap) {
        return Object.assign(Object.create(baseGetComputedStyle(element)), { touchAction: "none" });
      }
      return baseGetComputedStyle(element);
    };
    const controller = new BrowserToolboxSuperDragController({
      enabled: true,
      bindings: [{ context: "IMAGE", pattern: ["D", "R"], commandName: "BrowserToolbox.downloadImage" }],
    });
    const base = { button: 0, clientX: 50, clientY: 50 };
    assert.isFalse(controller.pointerDown({ ...base, target: doc.querySelector("#grab") }, ""));
    assert.isFalse(controller.pointerDown({ ...base, target: doc.querySelector("#zoomed") }, ""));
    assert.isFalse(controller.pointerDown({ ...base, target: doc.querySelector("#touch") }, ""));
    assert.isFalse(
      controller.pointerDown(
        { ...base, target: doc.querySelector("#normal"), defaultPrevented: true },
        "",
      ),
    );
    assert.isTrue(controller.pointerDown({ ...base, target: doc.querySelector("#normal") }, ""));
    controller.cancel();
  });
});
