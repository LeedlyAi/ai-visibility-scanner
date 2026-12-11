import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../src/scanner.html',import.meta.url),'utf8');
const script=source.match(/<script type="text\/x-dc"[^>]*>([\s\S]*?)<\/script>/)[1];
function scanner(){
  const events=[];
  const context={URLSearchParams,Date,Math,Set,Blob,location:{search:'?src=how-to-ai'},setTimeout:()=>0,clearTimeout(){},clearInterval(){},requestAnimationFrame:fn=>fn(),document:{getElementById:()=>null},window:{parent:{postMessage:message=>events.push(message)},scrollTo(){}},DCLogic:class{constructor(props={}){this.props=props}setState(change){this.state=Object.assign({},this.state,typeof change==='function'?change(this.state):change)}}};
  vm.runInNewContext(script+'\nglobalThis.ScannerComponent=Component;',context);
  const app=new context.ScannerComponent();
  app.state.form.url='fixture.example';
  return {app,events};
}
function findings(overrides={}){return {apiTech:{site_checks:{home_measured:true,title:true,meta_description:true,h1:true,json_ld:true,sitemap_measured:true,sitemap_xml:true,...overrides}}};}

test('first fix follows the actual measured issue and includes executable steps',()=>{
  const {app}=scanner();
  const missingTitle=app.firstFixView(findings({title:false,json_ld:false}));
  assert.equal(missingTitle.key,'title');
  assert.match(missingTitle.evidence,/did not contain a usable page title/);
  assert.equal(missingTitle.steps.length,3);
  assert.equal(app.firstFixView(findings({meta_description:false})).key,'description');
  assert.equal(app.firstFixView(findings({h1:false})).key,'heading');
  assert.equal(app.firstFixView(findings({json_ld:false})).key,'structured-data');
  assert.equal(app.firstFixView(findings({sitemap_xml:false})).key,'sitemap');
});

test('unmeasured or unknown checks never become missing signals',()=>{
  const {app}=scanner();
  const blocked=findings({home_measured:false,title:false,meta_description:false,h1:false,json_ld:false,sitemap_measured:false,sitemap_xml:false});
  assert.equal(app.measuredFixes(blocked).length,0);
  assert.equal(app.firstFixView(blocked).key,'incomplete');
  assert.equal(app.measuredFixes({}).length,0);
  assert.equal(app.firstFixView({}).key,'incomplete');
  assert.ok(app.observedChecks({}).every(row=>row.status==='Not measured'));
});

test('all-pass results get clearly labeled general advice without a manufactured defect',()=>{
  const {app}=scanner();
  assert.equal(app.measuredFixes(findings()).length,0);
  const view=app.firstFixView(findings());
  assert.equal(view.key,'review');
  assert.equal(view.stepsLabel,'A general recommendation');
  assert.match(view.why,/not a detected defect/);
});

test('API merge retains the request id and measured scores',()=>{
  const {app}=scanner();
  const merged=app.mergeApi(app.generate(app.state.form),{scan_request_id:'scan-123',ai_visibility_score:20,agent_readiness_score:80,technical_findings:findings().apiTech,serp_findings:{measured:true}});
  assert.equal(merged.scanRequestId,'scan-123');assert.equal(merged.ai,20);assert.equal(merged.agent,80);
});

test('valid email-only unlock preserves results, avoids a second scan, and emits one lead',async()=>{
  const {app,events}=scanner();
  const original={...findings({json_ld:false}),domain:'fixture.example',scanRequestId:'scan-123',ai:20,agent:80};
  app.state.current=original;app.state.screen='teaser';app.state.form.email='  reader@example.com  ';
  const calls=[];app.callEdge=async payload=>{calls.push(payload);return {contact_saved:true,scan_request_id:'scan-123'}};
  app.runScan=()=>{throw new Error('Must not rescan')};
  await app.unlockReport({preventDefault(){}});
  assert.equal(calls.length,1);
  assert.deepEqual(Object.keys(calls[0]).sort(),['email','lead_source','scan_request_id','website_url']);
  assert.equal(calls[0].email,'reader@example.com');assert.equal(calls[0].scan_request_id,'scan-123');
  assert.equal(app.state.current.apiTech,original.apiTech);assert.equal(app.state.current.ai,20);assert.equal(app.state.current.agent,80);
  assert.equal(app.state.screen,'results');assert.equal(app.state.unlocked,true);
  assert.equal(events.length,1);assert.equal(events[0].event,'scan_lead');
  await app.unlockReport();assert.equal(calls.length,1);assert.equal(events.length,1);
});

test('unverified contact saves and server failures keep the original results and email',async()=>{
  for(const response of [{success:true},{contact_saved:false},{contact_saved:true,scan_request_id:'wrong'}]){
    const {app,events}=scanner();
    const original={...findings({json_ld:false}),scanRequestId:'scan-123'};
    app.state.current=original;app.state.screen='teaser';app.state.form.email='reader@example.com';
    app.callEdge=async()=>response;await app.unlockReport();
    assert.equal(app.state.current,original);assert.equal(app.state.screen,'teaser');assert.equal(app.state.unlocked,false);
    assert.equal(app.state.form.email,'reader@example.com');assert.equal(app.state.unlockBusy,false);assert.match(app.state.unlockError,/try again/);assert.equal(events.length,0);
  }
  const {app,events}=scanner();app.state.current={scanRequestId:'scan-123'};app.state.form.email='reader@example.com';
  app.callEdge=async()=>{throw new Error('network unavailable')};await app.unlockReport();
  assert.equal(app.state.unlockBusy,false);assert.equal(events.length,0);assert.match(app.state.unlockError,/scan is still here/);
});

test('duplicate submissions are blocked while the contact save is pending',async()=>{
  const {app,events}=scanner();app.state.current={scanRequestId:'scan-123'};app.state.form.email='reader@example.com';
  let resolve;let calls=0;app.callEdge=()=>{calls++;return new Promise(done=>{resolve=done})};
  const first=app.unlockReport();await app.unlockReport();assert.equal(calls,1);assert.equal(app.state.unlockBusy,true);
  resolve({contact_saved:true,scan_request_id:'scan-123'});await first;assert.equal(events.length,1);
});

test('invalid email never reaches the contact API',async()=>{
  for(const value of ['', 'not-an-email','a@b','x'.repeat(255)+'@example.com']){
    const {app}=scanner();app.state.current={scanRequestId:'scan-123'};app.state.form.email=value;
    app.callEdge=()=>{throw new Error('invalid email reached API')};
    await app.unlockReport();assert.match(app.state.emailError,/email address/);assert.equal(app.state.unlocked,false);
  }
});

test('only an email input is present in the results unlock and no synthetic platform table is rendered',()=>{
  const template=source.split('<!-- FINDINGS-FIRST RESULTS:')[1].split('<!-- LOADING -->')[0];
  const inputs=[...template.matchAll(/<input\b[^>]*>/g)];
  assert.equal(inputs.length,1);assert.match(inputs[0][0],/type="email"/);assert.match(inputs[0][0],/required/);
  assert.match(template,/<form onsubmit=/);assert.match(template,/aria-invalid=/);assert.match(template,/aria-describedby=/);
  assert.doesNotMatch(template,/\{\{ (?:aiDetection|backlinks|authorityStats|contentStats|teaserVerdict)/);
  assert.doesNotMatch(template,/name="(?:name|phone|businessType|city|budget|consent)"/);
});


test('single-fix unlock describes scan evidence without implying additional hidden fixes',()=>{
  const {app}=scanner();
  app.state.current={...findings({title:false}),domain:'fixture.example'};
  const view=app.renderVals();
  assert.match(view.unlockIntro,/full scan evidence/);
  assert.doesNotMatch(view.unlockIntro,/rest of|more fixes/);
  assert.match(view.reportFixLabel,/1 confirmed recommendation/);
});

test('email input event and failed save retain the controlled value for retry',async()=>{
  const {app}=scanner();
  app.state.current={...findings({title:false}),scanRequestId:'scan-123',domain:'fixture.example'};
  app.emailInput({target:{value:'retry@example.com'}});
  app.callEdge=async()=>{throw new Error('temporary unavailable')};
  await app.unlockReport();
  assert.equal(app.renderVals().form.email,'retry@example.com');
  assert.match(source,/value="\{\{ form\.email \}\}" oninput="\{\{ onEmailInput \}\}"/);
});


function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject};}

test('navigation invalidates late success and failure without restoring the old scan',async()=>{
  for(const outcome of ['success','failure']){
    const {app,events}=scanner();
    app.state.current={scanRequestId:'old-scan'};app.state.screen='teaser';app.state.form.email='old@example.com';
    const request=deferred();app.callEdge=()=>request.promise;const pending=app.unlockReport();
    app.renderVals().runAnother();
    assert.equal(app.state.screen,'form');assert.equal(app.state.current,null);
    if(outcome==='success')request.resolve({contact_saved:true,scan_request_id:'old-scan'});else request.reject(new Error('late failure'));
    await pending;
    assert.equal(app.state.screen,'form');assert.equal(app.state.current,null);assert.equal(app.state.unlocked,false);
    assert.equal(app.state.unlockBusy,false);assert.equal(app.state.unlockError,'');assert.equal(events.length,0);
  }
});

test('late old responses cannot clear a newer unlock busy state or emit an old lead',async()=>{
  for(const outcome of ['success','failure']){
    const {app,events}=scanner();
    app.state.current={scanRequestId:'old-scan'};app.state.screen='teaser';app.state.form.email='old@example.com';
    const old=deferred(),next=deferred();let calls=0;app.callEdge=()=>++calls===1?old.promise:next.promise;
    const oldPending=app.unlockReport();app.renderVals().runAnother();
    app.state.current={scanRequestId:'new-scan',ai:91};app.state.screen='teaser';app.state.form.email='new@example.com';
    const newPending=app.unlockReport();
    if(outcome==='success')old.resolve({contact_saved:true,scan_request_id:'old-scan'});else old.reject(new Error('late failure'));
    await oldPending;
    assert.equal(app.state.current.scanRequestId,'new-scan');assert.equal(app.state.screen,'teaser');assert.equal(app.state.unlockBusy,true);assert.equal(app._unlockInFlight,true);assert.equal(app.state.unlockError,'');assert.equal(events.length,0);
    next.resolve({contact_saved:true,scan_request_id:'new-scan'});await newPending;
    assert.equal(app.state.current.scanRequestId,'new-scan');assert.equal(app.state.current.ai,91);assert.equal(app.state.screen,'results');assert.equal(app.state.unlockBusy,false);assert.equal(app._unlockInFlight,false);assert.equal(events.length,1);
  }
});

test('starting a new scan invalidates the pending contact save even before new findings arrive',async()=>{
  const {app,events}=scanner();app.state.current={scanRequestId:'old-scan'};app.state.screen='teaser';app.state.form.email='old@example.com';
  const request=deferred();app.callEdge=()=>request.promise;const pending=app.unlockReport();
  app.runScan=()=>app.setState({screen:'loading'});app.startScan();
  request.resolve({contact_saved:true,scan_request_id:'old-scan'});await pending;
  assert.equal(app.state.screen,'loading');assert.equal(app.state.unlocked,false);assert.equal(events.length,0);
});

test('unlock links the Leedly report page when one exists and keeps the download otherwise',async()=>{
  const url='https://report.leedly.com/r/7a1d2b30-5c4e-4f6a-9b8c-0d1e2f3a4b5c';
  for (const [given,expected] of [[url,url],['https://evil.example/r/x',''],[undefined,'']]) {
    const {app}=scanner();
    app.state.current={...findings(),domain:'fixture.example',scanRequestId:'scan-123'};app.state.screen='teaser';app.state.form.email='reader@example.com';
    app.callEdge=async()=>({contact_saved:true,scan_request_id:'scan-123',report_url:given});
    await app.unlockReport();
    assert.equal(app.state.unlocked,true);
    assert.equal(app.state.current.reportUrl,expected);
  }
  assert.match(source,/href="\{\{ reportUrl \}\}"[^>]*>Open your full report</);
  assert.match(source,/value="\{\{ noReportUrl \}\}"[^>]*><button class="cr-secondary"[^>]*>Download your report/);
});

test('unlock preview lists only what this scan measured',()=>{
  const {app}=scanner();
  const full={apiTech:{site_checks:{home_measured:true,https_ok:true,title:false,meta_description:false,h1:true,json_ld:false,sitemap_measured:true,sitemap_xml:false},llm_mentions:{measured:true,chatgpt_mentions:3}},domain:'fixture.example'};
  const items=app.unlockIncludes(full);
  assert.equal(items[0].text,'4 fixes found on fixture.example, in recommended order');
  assert.equal(JSON.stringify(items.filter(i=>i.cls==='cr-locked').map(i=>i.text)),JSON.stringify(app.measuredFixes(full).slice(1,4).map(f=>f.title)));
  assert.ok(items.some(i=>i.text==='6 of 6 site checks, with what we found'));
  assert.ok(items.some(i=>/scorecard page/.test(i.text)));
  const blocked=app.unlockIncludes({apiTech:{site_checks:{home_measured:false},llm_mentions:{measured:false}},domain:'fixture.example'});
  assert.equal(JSON.stringify(blocked.map(i=>i.text)),JSON.stringify(['Check-by-check results for fixture.example']));
  assert.match(source,/<details class="cr-details" open="{{ detailsOpen }}">/);
  assert.match(source,/rel="noopener nofollow">Open your full report/);
});
