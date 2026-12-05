import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useMobileSidebar } from "../src/useMobileSidebar";
import "../src/styles.css";
import "../src/softCorners.css";
import "../src/mobileSidebar.css";

function Fixture() {
  const [collapsed, change] = useState(true);
  const open = useMobileSidebar(collapsed, change);
  return <main className="threadColumn">
    <div className="workspace">
      {!collapsed && <button className="mobileSidebarBackdrop" aria-label="收起侧栏" onClick={() => open(false)} />}
      <nav id="conversation-sidebar" className={`threadList ${collapsed ? "collapsed" : ""}`}>
        <button type="button" onClick={() => open(false)}>收起</button><p>侧栏动画测试</p>
      </nav>
      <section className="conversation"><div className="messages">
        <button id="open" onClick={() => open(true)}>展开侧栏</button>
      </div></section>
    </div>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
