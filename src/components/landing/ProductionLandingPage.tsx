"use client";

import { useState } from "react";
import Image from "next/image";
import brandLogo from "../../../public/thinkroom-bulb.png";
import Waves from "./Waves";
import "./fieldwork.css";

const messages = [
  { initials: "MP", name: "Maya Patel", time: "10:04", text: "Asha, can you update the API docs by Thursday?", label: "Assign work", owner: "Asha Shah", due: "Thursday", change: "Task created" },
  { initials: "AS", name: "Asha Shah", time: "10:12", text: "I can do it. Let's move the deadline to Friday.", label: "Move deadline", owner: "Asha Shah", due: "Friday", change: "Deadline updated" },
  { initials: "RK", name: "Ravi Kumar", time: "10:18", text: "I'll take over the API docs. Friday still works.", label: "Hand off", owner: "Ravi Kumar", due: "Friday", change: "Assignee updated" },
];

const questions = [
  ["Where does the conversation happen?", "Your team chats in a ThinkRoom room. Open the workspace beside the conversation to see what the team has agreed to and who is doing what."],
  ["What happens if the AI is unsure?", "Some uncertain or invalid results appear in Review with a reason and a source excerpt when available. You can also correct task details and review proposed decisions."],
  ["Can I trace a task or decision back to chat?", "Open Source Evidence on a supported workspace card to see the messages that informed it."],
];

function Wordmark() {
  return <a className="fw-brand" href="#top"><Image src={brandLogo} alt="" width={36} height={36} className="fw-mark" />ThinkRoom</a>;
}

export default function ProductionLandingPage({ onEnterChat, onEnterResources }: {
  onEnterChat: () => void;
  onEnterResources: () => void;
}) {
  const [step, setStep] = useState(0);
  const [showSource, setShowSource] = useState(false);
  const current = messages[step];

  return (
    <div className="fw" id="top">
      <header className="fw-nav fw-shell">
        <Wordmark />
        <nav aria-label="Main navigation">
          <a href="#sample-room">Product</a>
          <a href="#evidence">Evidence</a><a href="#faq">FAQ</a>
        </nav>
        <div className="fw-nav-actions">
          <button className="fw-link" onClick={onEnterChat}>Sign in</button>
          <button className="fw-btn fw-secondary" onClick={onEnterResources}>Get started <span aria-hidden="true">↗</span></button>
        </div>
      </header>
      <main>
        <section className="fw-hero" aria-labelledby="fw-heading">
          <div className="fw-hero-background" aria-hidden="true">
            <Waves lineColor="#69ff8b" accentColor="#94a3b8" dpr={1} />
          </div>
          <div className="fw-shell fw-intro">
            <p className="fw-kicker"><span /> Project memory for engineering teams</p>
            <h1 id="fw-heading">The plan changed.<br /><em>Stay in the loop.</em></h1>
            <p className="fw-lede">Talk through the work. ThinkRoom turns your room chat into tasks and decisions you can trace back to the conversation.</p>
            <div className="fw-actions">
              <button className="fw-btn fw-primary" onClick={onEnterResources}>Get started <span aria-hidden="true">↗</span></button>
              <a className="fw-btn fw-secondary" href="#sample-room">Explore sample room <span aria-hidden="true">↓</span></a>
            </div>
          </div>

          </section>
        <section className="fw-shell fw-demo" id="sample-room" aria-labelledby="fw-demo-title">
            <h2 className="fw-display" id="fw-demo-title">One task. Three messages.</h2>
            <div className="fw-window">
              <div className="fw-window-bar"><span><b aria-hidden="true">#</b> release-planning</span><span className="fw-demo-label">Sample room</span></div>
              <div className="fw-steps" aria-label="Sample conversation steps">
                {messages.map((message, index) => (
                  <button type="button" key={message.label} aria-pressed={step === index} onClick={() => { setStep(index); setShowSource(false); }}>
                    <span aria-hidden="true">0{index + 1}</span>{message.label}
                  </button>
                ))}
              </div>
              <div className="fw-workbench" aria-live="polite">
                <div className="fw-thread">
                  <p className="fw-ui-title">Conversation</p>
                  {messages.slice(0, step + 1).map((message, index) => (
                    <div key={message.time} className={showSource && step === index ? "fw-message fw-message-source" : "fw-message"} id={`fw-message-${index}`}>
                      <span className="fw-avatar" aria-hidden="true">{message.initials}</span>
                      <div><div className="fw-byline">{message.name} <time>{message.time}</time></div><p>{message.text}</p></div>
                    </div>
                  ))}
                </div>
                <div className="fw-result">
                  <p className="fw-ui-title"><span aria-hidden="true">✦</span> AI Workspace</p>
                  <div className="fw-task">
                    <div className="fw-task-top"><span>TR-014</span><span className="fw-pending">Pending</span></div>
                    <h2>Update the API docs</h2>
                    <dl><div><dt>Assignee</dt><dd>{current.owner}</dd></div><div><dt>Due</dt><dd>{current.due}</dd></div></dl>
                    <button type="button" className="fw-source-btn" aria-expanded={showSource} aria-controls="fw-evidence" onClick={() => setShowSource(!showSource)}>Source evidence <span aria-hidden="true">{showSource ? "−" : "+"}</span></button>
                    <p id="fw-evidence" className="fw-evidence" hidden={!showSource}>{current.name} · {current.time}<br />“{current.text}”</p>
                  </div>
                  <p className="fw-event"><span />{current.change} <span className="fw-count">1 task</span></p>
                </div>
              </div>
            </div>
            <p className="fw-caption">Try changing the deadline and handing off the work. The task keeps the same ID.</p>
        </section>

        <section className="fw-shell fw-features" aria-labelledby="fw-features">
          <h2 id="fw-features">Keep track of what changed.</h2>
          <div className="fw-feature-grid">
            <article className="fw-feature-mint">
              <div className="fw-feature-art fw-deadline-art" aria-label="API docs deadline moved from Thursday to Friday">
                <div className="fw-mini-ticket"><span>TR-014 <b>↗</b></span><strong>Update API docs</strong><small><i /> Asha Shah</small></div>
                <div className="fw-date-change"><span><small>PREVIOUS</small><s>Thursday</s></span><b aria-hidden="true">→</b><span><small>UPDATED</small><strong>Friday</strong></span></div>
              </div>
              <h3>Track commitments</h3><p>Keep the task, owner, and deadline together as the team updates the plan.</p>
            </article>
            <article className="fw-feature-peach">
              <div className="fw-feature-art fw-history-art" aria-label="Friday release replaces Thursday release">
                <div className="fw-history-line" aria-hidden="true" />
                <div className="fw-history-entry"><i /><div><small>SUPERSEDED</small><s>Ship on Thursday</s></div></div>
                <div className="fw-history-entry fw-history-current"><i /><div><small>CURRENT DECISION</small><strong>Ship on Friday</strong><span>“Friday gives us time for QA.”</span></div></div>
              </div>
              <h3>Keep decision history</h3><p>See which decision replaced the old one and open the messages behind it.</p>
            </article>
            <article className="fw-feature-blue">
              <div className="fw-feature-art fw-recap-art" aria-label="Example room recap with decisions and next steps">
                <div className="fw-recap-sheet"><span className="fw-recap-title">✦ Catch Me Up <small>Room recap</small></span><div><i>✓</i><span>Friday release confirmed</span></div><div><i>↗</i><span>API docs handed to Ravi</span></div><div><i>◷</i><span>QA review is next</span></div></div>
              </div>
              <h3>Get back up to speed</h3><p>Open a room recap for the decisions and next steps you missed while away.</p>
            </article>
          </div>
        </section>

        <section className="fw-shell fw-proof" id="evidence" aria-labelledby="fw-proof-title">
          <div><p className="fw-kicker">Source evidence</p><h2 className="fw-display" id="fw-proof-title">Who moved<br />the deadline?</h2><p>Open the source on a task or decision to see who said it, when, and in what words.</p></div>
          <figure><figcaption>TR-014 <span>Deadline updated</span></figcaption><blockquote>“I can do it. Let’s move the deadline to Friday.”</blockquote><p>Asha Shah <time>10:12</time></p></figure>
        </section>
        <section className="fw-shell fw-faq" id="faq">
          <h2>Common questions</h2>
          <div>
            {questions.map(([question, answer]) => (
              <details key={question}><summary>{question}<span aria-hidden="true">+</span></summary><p>{answer}</p></details>
            ))}
          </div>
        </section>

      </main>
      <footer className="fw-footer" aria-label="Thinkroom footer">
        <div className="fw-shell">
          <div className="fw-footer-top">
            <div>
              <h2>Great work starts<br />with a conversation.</h2>
              <div className="fw-actions">
                <button className="fw-btn fw-secondary" onClick={onEnterResources}>Start your room <span aria-hidden="true">↗</span></button>
                <a className="fw-btn fw-secondary" href="#sample-room">Explore the product <span aria-hidden="true">↑</span></a>
              </div>
            </div>
            <nav aria-label="Footer navigation">
              <a href="#sample-room">Product ↗</a>
              <a href="#evidence">Source evidence ↗</a>
              <a href="https://github.com/siddpuhan/thinkroom-AI">GitHub ↗</a>
            </nav>
          </div>
          <a href="#top" className="fw-footer-name" aria-label="Thinkroom, back to top">Thinkroom</a>
          <div className="fw-footer-bottom"><Wordmark /><span>Built for teams that talk things through.</span><a href="#top">Back to top ↑</a></div>
        </div>
      </footer>
    </div>
  );
}
