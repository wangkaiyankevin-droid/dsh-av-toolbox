/** Windowless native-DSH UI verification. Uses only the isolated host report
 * created by host-smoke.mjs. Never points this at the desktop profile.
 * Run: <node> tests/host-ui-smoke.mjs <isolated-report.json>
 * Save/Photos responses are intercepted: no native chooser or Photos app opens.
 */
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,copyFileSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createLibrary,targets} from '../library.mjs';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const report=JSON.parse(readFileSync(process.argv[2],'utf8'));
assert(report.root.includes('/dsh-av-host-smoke-')&&report.desktopProfileTouched===false);
const library=createLibrary(report.state),session=report.nativeCommand.sessionId,fixtureDir=join(report.root,'ui-fixtures');
mkdirSync(fixtureDir,{recursive:true});
library.setSettings({connection:'auto',llm_enabled:false,proxy_url:''});library.put('preference',{id:'narration',text:''});
const python=process.env.AV_TOOLBOX_PYTHON || fileURLToPath(new URL('../.venv/bin/python',import.meta.url));
const ffmpeg=execFileSync(python,['-c','import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],{encoding:'utf8'}).trim();
const sample=join(fixtureDir,'real-short.mp4');
execFileSync(ffmpeg,['-y','-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=blue:s=80x64:r=24','-f','lavfi','-i','sine=f=300','-t','0.8','-c:v','libx264','-c:a','aac',sample]);
const stamp='2026-11-27T08:00:00.000Z';
const fixture=(id,name,kind,tool,extra={})=>{
  const path=join(fixtureDir,id+'-'+name);writeFileSync(path,kind==='text'?'用于界面测试的配音文案。':'UI fixture; not a production media output.');
  const asset={id:'ui-'+id,name,kind,tool,format:name.split('.').pop().toLowerCase(),size:2*1024**2,created_at:stamp,session,paths:[path],duration:3,has_audio:kind!=='text',has_video:kind==='video',...extra};
  asset.targets=targets(asset);library.put('asset',asset);return asset;
};
const video=fixture('video','短片.mp4','video','download');
copyFileSync(sample,video.paths[0]);
const long=fixture('long','长片.mp4','video','download',{duration:30,has_audio:false});
const audio=fixture('audio','声音.wav','audio','extract_audio');
const narration=fixture('narration','配音成品.wav','audio','tts',{duration:12});
execFileSync(ffmpeg,['-y','-hide_banner','-loglevel','error','-f','lavfi','-i','anullsrc=r=24000:cl=mono','-t','12',narration.paths[0]]);
library.put('asset',{...narration,targets:audio.targets});
const text=fixture('text','旁白.txt','text','transcribe');
const live=fixture('live','动态照片','livephoto','livephoto',{format:'Live Photo',has_video:true});
const {id:customVoiceId,name:customVoiceName}=report.voiceFixture;
const voiceDirectory=join(library.engineDir,'voices',customVoiceId);
const evidence={host:report.baseURL,desktopProfileTouched:false,headless:true,screenshots:0,onlineModelRequests:0,checks:[],nativeDialogsOpened:0};
const browser=await chromium.launch({executablePath:chromium.executablePath(),headless:true,chromiumSandbox:true,args:['--mute-audio']});
const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage();
page.setDefaultTimeout(8000);
const errors=[],nativeCalls=[];page.on('pageerror',error=>errors.push(error.message));
const check=(name)=>{evidence.checks.push(name);console.log('PASS '+name);};
const api=async(name,data)=>{const r=await context.request.fetch(report.baseURL+'/av-toolbox/api/'+name+'?session='+session,{method:data?'POST':'GET',...(data?{data}: {})});assert(r.ok(),await r.text());return r.json();};
const nav=page.getByRole('navigation');
const dock=page.locator('.av-dock:visible');
const toolIds = {'视频下载':'download','视频提取音频':'extract_audio','视频转Live':'livephoto','音频转文字':'transcribe','本地配音':'tts'};
const dockLabels = [...Object.keys(toolIds),'资产中心','设置'];
// Check the actual controls, including disabled menu items and file-picker labels.
async function checkActionLayout(scope) {
  const actions=scope.locator('button:visible,summary:visible,label.av-upload:visible,label.av-cookie-upload:visible');
  const problems=await actions.evaluateAll(nodes=>nodes.flatMap(el=>{
    const parts=[...el.children].filter(child=>child.tagName!=='INPUT');
    const [icon,label,arrow]=parts;
    if (el.matches('.av-table .av-asset-actions > .av-button, .av-dock-tools > .av-button')) {
      return parts.length===2 && icon?.dataset.avIcon && label?.textContent.trim() ? [] : ['Invalid asset action: '+el.textContent];
    }
    if(parts.length!==3 || !icon?.dataset.avIcon || icon.dataset.avIcon==='chevron'
      || !label?.classList.contains('av-action-label') || !label.textContent.trim()
      || arrow?.dataset.avIcon!=='chevron') return ['Incomplete: '+el.outerHTML.slice(0,180)];
    const [left,middle,right]=parts.map(part=>part.getBoundingClientRect());
    if(!(left.width>0 && middle.width>0 && right.width>0 && left.right<=middle.left+1 && middle.right<=right.left+1)
      || [icon,arrow].some(svg=>svg.getAttribute('aria-hidden')!=='true'))
      return ['Misaligned: '+label.textContent];
    return [];
  }));
  assert(await actions.count()>0);
  assert.deepEqual(problems,[]);
}
async function openTool(name){
  const previous=(await api('state')).current_flow_id;
  await dock.locator('.av-dock-tools').getByRole('button',{name,exact:true}).click();
  return (await nextFlow(previous,toolIds[name])).card;
}
async function until(callback){for(let i=0;i<60;i++){if(await callback())return;await new Promise(r=>setTimeout(r,80));}assert.fail('Expected UI state did not settle');}
async function checkDockPosition(phase) {
  const seat = page.locator('[data-composer-seat]:visible').filter({has:page.locator('.av-dock:visible')});
  await seat.locator('.av-dock-actions button').first().waitFor();
  // Sample the same frame; the native sidebar also responds to a viewport resize.
  const {box,bar,above} = await seat.evaluate(root => {
    const box = root.querySelector('[data-composer-card]').getBoundingClientRect();
    const bar = root.querySelector('.av-dock-actions').getBoundingClientRect();
    const above = [...root.querySelectorAll('button')].flatMap(button => {
      const rect = button.getBoundingClientRect();
      if (!rect.width || rect.top >= box.top) return [];
      const icons = button.querySelectorAll('svg');
      return [{label:button.textContent.trim(), ...rect.toJSON(),
        iconLeft:icons[0]?.getBoundingClientRect().left,
        contentRight:button.lastElementChild.getBoundingClientRect().right}];
    });
    return {box:box.toJSON(),bar:bar.toJSON(),above};
  });
  assert.deepEqual(above.map(b => b.label), dockLabels);
  assert(above.every(b => Math.abs(b.y - above[0].y) <= 1), 'All shortcuts must share one row');
  assert.ok(Math.abs(above[0].left-box.left)<=1 && Math.abs(bar.width-box.width)<=1
    && Math.abs(above.at(-1).right-box.right)<=1, JSON.stringify({phase,box,bar,above}));
  const gap = box.top - above[0].bottom;
  assert.ok(gap >= 0 && gap <= 2, `${phase}: toolbar-to-composer gap is ${gap}px`);
  const siblingGaps = [0, 1, 2, 3, 5].map(i => above[i+1].iconLeft - above[i].contentRight);
  assert(siblingGaps.every(value => value > 0 && value <= 12), `Visible gaps within shortcut groups: ${siblingGaps}`);
  assert(above.every(button => button.height === above[0].height && button.height >= 28));
  (evidence.dockSpacing ??= []).push({phase, width:page.viewportSize().width, gap, siblingGaps});
  const strip = seat.locator('.av-dock-tools');
  const sizes = await strip.evaluate(el => ({content:el.scrollWidth, visible:el.clientWidth}));
  if (bar.width >= 630) assert(sizes.content <= sizes.visible + 1, JSON.stringify(sizes));
  if (sizes.content > sizes.visible + 1) {
    const last = strip.getByRole('button',{name:'本地配音',exact:true});
    await last.focus();
    assert(await last.evaluate(b=>{
      const r=b.getBoundingClientRect();
      return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }), 'Last shortcut must be reachable while utilities stay in place');
    await strip.getByRole('button',{name:'视频下载',exact:true}).focus();
  }
  if (phase === 'empty') {
    const workspace = seat.getByRole('button', {name:'选择工作区', exact:true});
    const preset = seat.locator('[data-slot="conversation.hero.agentPreset"] button');
    for (const picker of [workspace, preset]) {
      assert(await picker.evaluate(el => el.getBoundingClientRect().top >=
        el.closest('[data-composer-seat]').querySelector('[data-composer-card]').getBoundingClientRect().bottom - 1),
        'Native picker must be below the entire composer');
      await picker.click();
      await until(async () => (await picker.getAttribute('aria-expanded')) === 'true');
      await page.keyboard.press('Escape');
      await until(async () => (await picker.getAttribute('aria-expanded')) === 'false');
    }
  }
}
async function nextFlow(previous,tool){let flow;await until(async()=>{const s=await api('state');flow=s.flows.find(f=>f.id===s.current_flow_id);return flow?.id!==previous&&flow?.tool===tool;});const card=page.locator(`article[data-av-flow="${flow.id}"]`);await card.waitFor();await until(async()=>await card.getAttribute("data-current-task")==="true");return {flow,card};}
try{
  await page.route('**/av-toolbox/api/save?**',async route=>{nativeCalls.push({route:'save',data:route.request().postDataJSON()});await route.fulfill({json:{saved:route.request().postDataJSON().ids.length}});});
  await page.route('**/av-toolbox/api/photos?**',async route=>{nativeCalls.push({route:'photos',data:route.request().postDataJSON()});await route.fulfill({json:{added:0,already:route.request().postDataJSON().ids.length}});});
  const firstFrames=[];
  await page.exposeFunction('recordSettingsOpen',frame=>firstFrames.push(frame));
  await page.addInitScript(()=>{
    const show=HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal=function(){
      show.call(this);
      if (!this.querySelector('.av-settings-form')) return;
      const labels=Array.from(this.querySelectorAll('label'),label=>label.textContent);
      window.recordSettingsOpen({title:this.querySelector('h1').textContent,
        download:labels.includes('连接方式'),tts:labels.includes('语速倍率'),
        loading:this.textContent.includes('正在读取设置')});
    };
  });
  let unblockSettings,readStarted=false;
  const slowRead=new Promise(resolve=>{unblockSettings=resolve;});
  const delayFirstSettings=async route=>{
    if (route.request().method()==='GET') {
      readStarted=true;
      await slowRead;
    }
    await route.continue();
  };
  await page.route('**/av-toolbox/api/tts-settings?**',delayFirstSettings);
  await page.goto(report.launchURL);await page.getByRole('button',{name:'音视频工具箱',exact:true}).first().waitFor();await page.waitForTimeout(400);
  if(await page.getByRole('button',{name:'继续',exact:true}).isVisible())await page.getByRole('button',{name:'继续',exact:true}).click();
  const onboarding = page.getByText('开始使用', {exact:true});
  await onboarding.waitFor({state:'visible',timeout:2500}).catch(()=>{});
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('button',{name:'视频下载',exact:true}).count(),0);
  const group=nav.getByRole('button',{name:'音视频工具箱',exact:true});
  await group.click();await dock.waitFor();
  const disposable = ['alpha','beta'].map(id => fixture(id,id+'.wav','audio','extract_audio'));
  await dock.getByRole('button',{name:'资产中心',exact:true}).click();
  const assetsDialog = page.getByRole('dialog',{name:'资产中心',exact:true});
  const deleteSelected = assetsDialog.getByRole('button',{name:'删除',exact:true});
  assert(await deleteSelected.isDisabled());
  const actions = assetsDialog.locator('[data-asset-id="ui-alpha"] .av-asset-actions');
  const buttons = actions.locator(':scope > button, :scope > .av-export-wrap > button');
  assert.deepEqual(await buttons.allTextContents(),['导出至','保存','重命名','删除']);
  const buttonRows = await buttons.evaluateAll(nodes => nodes.map(button => ({
    y:button.getBoundingClientRect().y, arrow:!!button.querySelector('[data-av-icon="chevron"]'),
  })));
  assert.deepEqual(buttonRows.map(b=>b.arrow),[true,false,false,false]);
  assert(buttonRows.every(b=>Math.abs(b.y-buttonRows[0].y)<1));
  await assetsDialog.getByRole('button',{name:'配音成品.wav',exact:true}).click();
  const playerDialog = page.getByRole('dialog',{name:'配音成品.wav',exact:true});
  const audioHeight = await playerDialog.locator('.av-preview').evaluate(el=>el.clientHeight);
  assert(audioHeight>30 && audioHeight<80,'Audio preview height '+audioHeight);
  await playerDialog.getByRole('button',{name:'关闭',exact:true}).click();
  for (const file of disposable) await assetsDialog.getByLabel('选择 '+file.name,{exact:true}).check();
  await assetsDialog.getByLabel('搜索文件',{exact:true}).fill('alpha');
  await deleteSelected.click();
  const confirmation = page.getByRole('dialog',{name:'删除所选文件',exact:true});
  await confirmation.getByText(/2 个文件.*1 个在当前筛选结果之外/).waitFor();
  await confirmation.getByRole('button',{name:'取消',exact:true}).click();
  assert(disposable.every(f=>existsSync(f.paths[0])));
  await deleteSelected.click();
  await confirmation.getByRole('button',{name:'删除',exact:true}).click();
  await assetsDialog.getByText('已删除 2 个文件',{exact:true}).waitFor();
  assert(disposable.every(f=>!existsSync(f.paths[0])));
  assert(existsSync(narration.paths[0]));
  assert(await deleteSelected.isDisabled());
  await assetsDialog.getByRole('button',{name:'清除筛选',exact:true}).click();
  const retryFiles = ['retry-first','retry-second'].map(id => fixture(id,id+'.mp3','audio','download'));
  for (const f of retryFiles) await assetsDialog.getByLabel('选择 '+f.name,{exact:true}).check();
  const rejectOneDelete = async route => {
    if (route.request().postDataJSON().id === retryFiles[1].id) {
      return route.fulfill({status:409,json:{error:'请等文件保存或添加至相册后再删除。'}});
    }
    return route.continue();
  };
  await page.route('**/av-toolbox/api/delete?**',rejectOneDelete);
  await deleteSelected.click();
  await confirmation.getByRole('button',{name:'删除',exact:true}).click();
  await assetsDialog.getByRole('alert').filter({hasText:retryFiles[1].name}).waitFor();
  assert(!existsSync(retryFiles[0].paths[0]) && existsSync(retryFiles[1].paths[0]));
  assert(await assetsDialog.getByLabel('选择 '+retryFiles[1].name,{exact:true}).isChecked());
  await page.unroute('**/av-toolbox/api/delete?**',rejectOneDelete);
  await deleteSelected.click();
  await confirmation.getByRole('button',{name:'删除',exact:true}).click();
  await until(async()=>!existsSync(retryFiles[1].paths[0]));
  await assetsDialog.getByRole('button',{name:'关闭资产中心',exact:true}).click();
  check('single-row file actions, '+audioHeight+'px audio preview, cancel and confirm bulk deletion with a filtered selection');
  assert.equal(await group.getAttribute('aria-expanded'),null);
  assert.equal(await nav.getByRole('button',{name:'视频下载',exact:true}).count(),0);
  const toolbar=dock.locator('.av-dock-actions');
  assert.deepEqual(await toolbar.locator(':scope > div > button,:scope > div > span > button').allTextContents(),dockLabels);
  for (const shortcut of await toolbar.locator('.av-button').all()) {
    for (const hover of [false,true]) {
      if (hover) await shortcut.hover();
      const style=await shortcut.evaluate(button=>{
        const css=getComputedStyle(button);
        return [css.backgroundColor,css.borderTopWidth,css.boxShadow];
      });
      assert.deepEqual(style,['rgba(0, 0, 0, 0)','0px','none']);
    }
  }
  await checkActionLayout(toolbar);
  assert.deepEqual(await toolbar.locator('button:visible > svg:first-child').evaluateAll(icons=>icons.map(i=>i.dataset.avIcon)),
    ['download','audio','live','transcribe','voice','folder','settings']);
  assert.equal(await toolbar.locator('.av-dock-tools [data-av-icon="chevron"], .av-dock-tools [aria-haspopup]').count(),0);
  for (const [name,id] of Object.entries(toolIds)) {
    const previous = (await api('state')).current_flow_id;
    const button = toolbar.getByRole('button',{name,exact:true});
    await button.focus();
    await button.press('Enter');
    await nextFlow(previous,id);
  }
  check('five direct keyboard shortcuts open the matching forms; both utilities align on the right');
  const editor=page.locator('[data-composer-card]:visible [contenteditable=true]');
  await editor.fill('尚未发送的文稿');
  const settingsButton=dock.getByRole('button',{name:'设置',exact:true});
  const hub=page.getByRole('dialog',{name:'工具箱设置',exact:true});
  async function openSettingsHome() {
    await settingsButton.click();
    await hub.getByLabel('连接方式',{exact:true}).waitFor();
    await hub.getByLabel('语速倍率',{exact:true}).waitFor();
    assert.deepEqual(await hub.locator('.av-settings-title').allTextContents(),['视频下载','本地配音']);
    assert.equal(await hub.getByRole('navigation').count(),0);
    assert.equal(await hub.getByRole('button',{name:'保存设置',exact:true}).count(),1);
    assert.equal(await hub.getByRole('region',{name:'下载前预览'}).count(),0);
    assert.equal(await hub.locator('.av-tts-advanced').evaluate(el=>el.open),false);
  }
  const initialTask=(await api('state')).current_flow_id;
  await settingsButton.click();
  await until(()=>readStarted);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await hub.count(),0);
  await page.keyboard.press('Escape');
  const settingsReceived=page.waitForResponse(r=>r.url().includes('/api/tts-settings?'));
  unblockSettings();
  await (await settingsReceived).finished();
  await page.unroute('**/av-toolbox/api/tts-settings?**',delayFirstSettings);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await hub.count(),0);
  await openSettingsHome();
  const globalMode=hub.getByLabel('连接方式',{exact:true});
  const globalSpeed=hub.getByLabel('语速倍率',{exact:true});
  const siteOrder=(scope, domain)=>scope.getByRole('combobox',{name:domain+' 的连接尝试顺序',exact:true});
  await siteOrder(hub,'youtube.com').selectOption('direct');
  await globalMode.selectOption('proxy');
  await globalSpeed.fill('1.10');
  await hub.getByRole('button',{name:'保存设置'}).click();
  await hub.waitFor({state:'hidden'});
  await openSettingsHome();
  assert.equal(await globalMode.inputValue(),'proxy');
  assert.equal(await globalSpeed.inputValue(),'1.1');
  await globalMode.selectOption('direct');
  await globalSpeed.fill('1.35');
  await hub.getByRole('button',{name:'取消',exact:true}).click();
  await hub.waitFor({state:'hidden'});
  assert.equal((await api('state')).settings.connection,'proxy');
  assert.equal((await api('tts-settings')).options.speed,1.1);
  check('toolbox settings exposes both editable groups directly and shares one atomic save or cancel');
  assert.equal((await api('state')).current_flow_id,initialTask);
  assert.equal(await editor.textContent(),'尚未发送的文稿');
  await editor.fill('');
  let card=await openTool('视频下载');await card.getByLabel('视频链接',{exact:true}).fill('https://example.com/ui-draft.mp4');
  const downloadId=await card.getAttribute('data-av-flow');
  await until(async()=>(await api('state')).flows.find(f=>f.id===downloadId)?.params.url==='https://example.com/ui-draft.mp4');
  const recognize=card.getByRole('button',{name:'识别资源',exact:true});
  assert.equal(await card.getByRole('button',{name:'开始下载',exact:true}).count(),0);
  assert.equal(await card.getByLabel('下载规格',{exact:true}).count(),0);
  let identifyCount=0;
  await page.route('**/av-toolbox/api/identify?**',async route=>{
    identifyCount++;
    if (identifyCount===1) return route.fulfill({status:400,json:{error:'网站未提供可用的规格'}});
    const {id,url}=route.request().postDataJSON(), f=library.flow(session,id);
    const specs=[{id:'low',format:'mp4',label:'360p',total_bytes:1048576},
      {id:'high',format:'mp4',label:'720p',total_bytes:2097152},{id:'audio',format:'mp3',label:'128 kbps'}];
    const recognition={id:'ui-probe-'+identifyCount,url,title:'规格测试视频',duration:3,specs};
    const flow=library.update(f,{recognition,params:{...f.params,format:'mp4',spec_id:'low',recognition_id:recognition.id}});
    return route.fulfill({json:{flow}});
  });
  await recognize.click();
  await card.getByText('网站未提供可用的规格',{exact:true}).waitFor();
  assert.equal(await card.getByRole('button',{name:'开始下载',exact:true}).count(),0);
  await recognize.click();
  await card.getByRole('button',{name:'开始下载',exact:true}).waitFor();
  assert.equal(await card.getByLabel('下载规格',{exact:true}).locator('option').count(),2);
  await card.getByLabel('视频链接',{exact:true}).fill('example.com/another-video');
  await recognize.waitFor();
  assert.equal(await card.getByLabel('下载规格',{exact:true}).count(),0);
  await card.getByLabel('视频链接',{exact:true}).fill('https://example.com/ui-draft.mp4');
  await recognize.click();
  await card.getByLabel('下载规格',{exact:true}).selectOption('high');
  await card.getByText('下载量 2.0 MB',{exact:true}).waitFor();
  check('identify before download, retry empty results and discard specifications on link changes');
  const startDownload=card.locator('button[type="submit"]');
  assert.equal(await startDownload.innerText(),'开始下载');
  const linkField=card.getByLabel('视频链接',{exact:true});
  const checkContrast=()=>startDownload.evaluate(async button=>{
    getComputedStyle(button).backgroundColor;
    await Promise.allSettled(button.getAnimations().map(animation=>animation.finished));
    const css=getComputedStyle(button);
    function luminance(rgb) {
      const linear=rgb.match(/[\d.]+/g).slice(0,3).map(value=>{
        const channel=Number(value)/255;
        return channel<=.04045 ? channel/12.92 : ((channel+.055)/1.055)**2.4;
      });
      return linear[0]*.2126+linear[1]*.7152+linear[2]*.0722;
    }
    const [low,high]=[luminance(css.color),luminance(css.backgroundColor)].sort((a,b)=>a-b);
    return {background:css.backgroundColor,contrast:(high+.05)/(low+.05),opacity:css.opacity};
  });
  for(const colorScheme of ['dark','light']) {
    await page.emulateMedia({colorScheme});
    await until(()=>startDownload.evaluate((b,scheme)=>getComputedStyle(b).colorScheme===scheme,colorScheme));
    await linkField.click();
    const fieldStyle=await linkField.evaluate(el=>{
      const css=getComputedStyle(el);return [css.borderTopWidth,css.outlineOffset,css.outlineColor,css.color];
    });
    assert.deepEqual(fieldStyle.slice(0,2),['1px','0px']);assert.notEqual(fieldStyle[2],fieldStyle[3]);
    const idle=await checkContrast();
    await startDownload.hover();
    const hovered=await checkContrast();
    assert.notEqual(idle.background,hovered.background);
    await page.mouse.down();
    const pressed=await checkContrast();
    await linkField.hover();await page.mouse.up();
    // Hold only this test submission to inspect the actual in-flight disabled state.
    let pendingStart;
    const startRoute='**/av-toolbox/api/start?**';
    await page.route(startRoute,route=>{pendingStart=route;});
    await startDownload.click();
    await until(async()=>pendingStart && await startDownload.isDisabled());
    const disabled=await checkContrast();
    assert.equal(pendingStart.request().postDataJSON().params.spec_id,'high');
    await pendingStart.fulfill({json:{}});await page.unroute(startRoute);
    await until(()=>startDownload.isEnabled());
    for(const style of [idle,hovered,pressed,disabled]) {
      assert(style.contrast>=4.5 && style.opacity==='1',JSON.stringify({colorScheme,style}));
    }
  }
  check('download button retains readable text across hover, press and disabled states in both themes; URL focus stays on the field edge');
  const downloadShortcut=card.locator('.av-form-footer').getByRole('button',{name:'设置',exact:true});
  assert.equal(await card.getByRole('button',{name:/下载设置|查看标题、时长和大小/}).count(),0);
  assert.equal(await card.locator('.av-route-table').count(),0);
  let dialog=page.getByRole('dialog',{name:'视频下载设置',exact:true});
  let probeResult={status:'ready',title:'预读测试视频',domain:'example.com',duration:3,total_bytes:10485760,total_estimated:true};
  const probeCalls=[];
  await page.route('**/av-toolbox/api/download-settings/probe?**',async route=>{
    probeCalls.push(route.request().postDataJSON());
    await route.fulfill({json:probeResult});
  });
  await downloadShortcut.click();
  assert.equal(await dialog.getByLabel('语速倍率',{exact:true}).count(),0);
  const network=dialog.getByRole('region',{name:'网络连接'});
  const mode=network.getByLabel('连接方式',{exact:true});
  const proxy=network.getByLabel('代理地址',{exact:true});
  const routes=network.getByRole('table',{name:'网站自动连接顺序'});
  const cookies=dialog.locator('summary').filter({hasText:'网站登录凭据'});
  await cookies.click();
  assert.equal(await dialog.getByLabel(/导入 .+ 网站登录凭据/).count(),3);
  await checkActionLayout(dialog);
  await cookies.click();
  assert.equal(await mode.inputValue(),'proxy');
  await mode.selectOption('auto');
  assert.deepEqual(await routes.getByRole('columnheader').allTextContents(), ['网站','连接尝试顺序','下载方法']);
  assert(await routes.locator('tbody tr').evaluateAll(rows => rows.length > 0 && rows.every(row => row.cells.length === 3)));
  assert.equal(await siteOrder(routes,'youtube.com').inputValue(),'direct');
  assert.equal(await siteOrder(routes,'douyin.com').locator('option:checked').textContent(),'自动（直连 → 代理）');
  await siteOrder(routes,'youtube.com').selectOption('auto');
  await siteOrder(routes,'douyin.com').selectOption('proxy');
  await mode.selectOption('proxy');
  assert.equal(await routes.count(),0);
  await network.getByText('所有网站均通过代理下载。').waitFor();
  await proxy.fill('http://127.0.0.1:7890');
  await mode.selectOption('direct');
  assert.equal(await proxy.count(),0);
  await network.getByText('所有网站均使用直连。').waitFor();
  await mode.selectOption('auto');
  assert.equal(await proxy.inputValue(),'http://127.0.0.1:7890');
  await routes.waitFor();
  assert.equal(probeCalls.length,0);
  await dialog.getByRole('button',{name:'查看标题、时长和大小',exact:true}).click();
  await dialog.getByText('预计大小 10.0 MB',{exact:true}).waitFor();
  await dialog.getByText('预读测试视频',{exact:true}).waitFor();
  await dialog.getByText(/时长 0:03/).waitFor();
  assert.equal(probeCalls.at(-1).url,'https://example.com/ui-draft.mp4');
  assert.equal(probeCalls.at(-1).proxy_url,'http://127.0.0.1:7890');
  assert.equal(probeCalls.at(-1).domain_connections['youtube.com'],'auto');
  assert.equal(probeCalls.at(-1).domain_connections['douyin.com'],'proxy');
  probeResult={...probeResult,total_estimated:false};
  await dialog.getByRole('button',{name:'查看标题、时长和大小',exact:true}).click();
  await dialog.getByText('文件大小 10.0 MB',{exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await until(()=>downloadShortcut.evaluate(el=>document.activeElement===el));
  await card.getByLabel('下载规格',{exact:true}).selectOption('high');
  await card.getByLabel('保存格式',{exact:true}).selectOption('mp3');
  await downloadShortcut.click();
  await until(async()=>await mode.inputValue()==='proxy');
  await mode.selectOption('auto');
  assert.equal(await proxy.inputValue(),'');
  assert.equal(await dialog.locator('.av-probe').count(),0);
  probeResult={status:'ready',title:'无大小测试视频',domain:'example.com',duration:3,total_bytes:null};
  await dialog.getByRole('button',{name:'查看标题、时长和大小',exact:true}).click();
  await dialog.getByText('网站未提供文件大小',{exact:true}).waitFor();
  assert.equal(await siteOrder(routes,'youtube.com').inputValue(),'direct');
  assert.equal(await siteOrder(routes,'douyin.com').inputValue(),'auto');
  await siteOrder(routes,'youtube.com').selectOption('auto');
  await siteOrder(routes,'douyin.com').selectOption('proxy');
  assert.equal(probeCalls.at(-1).spec_id,'audio');assert.equal(probeCalls.at(-1).format,'mp3');
  await proxy.fill('unfinished-proxy');
  await mode.selectOption('direct');
  assert.equal(await dialog.locator('.av-probe').count(),0);
  probeResult={status:'access_required',error:'该视频需要网站登录凭据，请导入 cookies.txt 后重试。'};
  await dialog.getByRole('button',{name:'查看标题、时长和大小',exact:true}).click();
  await dialog.getByRole('alert').filter({hasText:'该视频需要网站登录凭据'}).waitFor();
  assert.equal(probeCalls.at(-1).connection,'direct');
  await dialog.getByRole('button',{name:'保存设置',exact:true}).click();
  await until(async()=>(await api('state')).settings.connection==='direct');
  assert.equal((await api('state')).current_flow_id,downloadId);
  await openSettingsHome();
  await until(async()=>await globalMode.isEnabled() && await globalMode.inputValue()==='direct');
  await globalMode.selectOption('auto');
  assert.equal(await siteOrder(hub,'youtube.com').locator('option:checked').textContent(),'自动（代理 → 直连）');
  assert.equal(await siteOrder(hub,'douyin.com').inputValue(),'proxy');
  await globalMode.selectOption('proxy');
  await hub.getByRole('button',{name:'保存设置'}).click();
  await hub.waitFor({state:'hidden'});
  await downloadShortcut.click();
  await until(async()=>await mode.isEnabled() && await mode.inputValue()==='proxy');
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  assert.equal(await linkField.inputValue(),'https://example.com/ui-draft.mp4');
  check('route table and manual metadata lookup live exclusively in download settings; saving preserves the current task');

  card=await openTool('音频转文字');
  const oldDraft=page.locator(`article[data-av-flow="${downloadId}"]`);
  assert.equal(await oldDraft.getAttribute('data-current-task'),'false');
  const transcribeId=await card.getAttribute('data-av-flow');
  await oldDraft.getByRole('button',{name:'继续填写'}).click();
  const continued=await nextFlow(transcribeId,'download');
  assert.notEqual(continued.flow.id,downloadId);
  assert.equal(await continued.card.getByLabel('视频链接',{exact:true}).inputValue(),'https://example.com/ui-draft.mp4');
  assert.equal(await oldDraft.getAttribute('data-current-task'),'false');
  card=await openTool('音频转文字');
  async function verifyScopedSettings() {
    assert.equal(await page.locator('.av-card .av-route-table').count(),0);
    assert.equal(await page.locator('.av-card').getByRole('button',{name:'视频下载设置',exact:true}).count(),0);
    assert.equal(await page.getByRole('dialog',{name:'视频下载设置',exact:true}).count(),0);
  }
  await verifyScopedSettings();
  await openSettingsHome();
  await hub.getByRole('button',{name:'关闭工具箱设置'}).click();
  await card.getByLabel('识别语言',{exact:true}).waitFor();
  check('same conversation retains read-only earlier tasks and copies historical draft values into a new editable form');

  card=await openTool('视频转Live');const liveFlowId=await card.getAttribute('data-av-flow');
  await card.getByRole('heading',{name:'视频转Live',exact:true}).waitFor();
  await verifyScopedSettings();
  await card.locator('input[type=file]').setInputFiles([{name:'batch-one.mp4',mimeType:'video/mp4',buffer:readFileSync(sample)},{name:'batch-two.mp4',mimeType:'video/mp4',buffer:readFileSync(sample)}]);
  await until(async()=>(await api('state')).flows.find(f=>f.id===liveFlowId)?.inputs.length===2);
  assert.equal(await card.locator('.av-file-list>li').count(),2);assert.equal(await card.getByRole('button',{name:'生成 Live Photo',exact:true}).isEnabled(),true);
  await checkActionLayout(card);
  check('real two-file video upload and persistent batch Live Photo form');

  card=await openTool('本地配音');const ttsId=await card.getAttribute('data-av-flow');
  const longText='长文配音测试。'.repeat(220);await card.getByLabel('配音文字',{exact:true}).fill(longText);
  const readingStyle='前半段轻声，最后一句放慢。';
  await card.getByLabel('朗读风格（可选）').fill(readingStyle);
  assert.equal(await card.getByLabel('配音文字',{exact:true}).getAttribute('maxlength'),null);
  await card.getByRole('button',{name:'置顶这段文字',exact:true}).click();await card.getByText('这段文字已置顶',{exact:true}).waitFor();
  assert.equal((await api('state')).pinned_text,longText);
  await card.getByLabel('配音文字',{exact:true}).fill('替换内容');await card.getByRole('button',{name:'使用置顶文字',exact:true}).click();
  assert.equal(await card.getByLabel('配音文字',{exact:true}).inputValue(),longText);
  await verifyScopedSettings();
  await card.getByRole('button',{name:'音色管理',exact:true}).click();
  dialog=page.getByRole('dialog',{name:'音色管理'});await dialog.waitFor();await checkActionLayout(dialog);
  const builtinRows=dialog.locator('.av-voice-list>li').filter({hasText:'系统音色'});
  assert(await builtinRows.count()>0);assert.equal(await builtinRows.first().getByRole('button',{name:'追加训练',exact:true}).count(),0);
  await dialog.getByRole('button',{name:'关闭音色管理',exact:true}).click();check('long narration, pinned text reuse and system voice controls');

  assert.equal(await page.getByRole('navigation').getByRole('button',{name:'音色管理',exact:true}).count(),0);
  await card.getByRole('button',{name:'音色管理',exact:true}).click();
  await builtinRows.first().getByRole('button',{name:'使用',exact:true}).click();
  await until(async()=>Boolean(await card.getByLabel('音色',{exact:true}).inputValue()));
  assert.equal((await api('state')).current_flow_id,ttsId);
  assert.equal(await card.getByLabel('配音文字',{exact:true}).inputValue(),longText);
  await card.getByRole('button',{name:'音色管理',exact:true}).click();
  await dialog.getByRole('button',{name:'新建音色',exact:true}).click();
  const trainer=await nextFlow(ttsId,'tts');
  await trainer.card.getByLabel('音色名称',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'音色管理',exact:true}).count(),0);
  check('voice manager belongs only to the current narration form; using a voice keeps its text, training opens under narration');
  const progressArea=card.locator('.av-progress-area');
  function runningNarration(progress,message){
    library.update(library.flow(session,ttsId),{status:'running',progress,message});
  }
  runningNarration({percent:0},'正在合成第 1/1 段');
  await progressArea.locator('.av-generating').waitFor();
  assert.equal(await progressArea.locator('progress').count(),0);
  assert(!(await progressArea.innerText()).includes('%'));
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await progressArea.locator('.av-generating').evaluate(el=>getComputedStyle(el).animationName),'none');
  await page.emulateMedia({reducedMotion:'no-preference'});
  runningNarration({phase:'synthesizing',percent:32.7,eta_seconds:5},'正在合成第 2/3 段');
  await progressArea.getByText(/已完成 32% · 预计剩余/).waitFor();
  assert.equal(await progressArea.locator('progress').getAttribute('value'),'32.7');
  await progressArea.locator('.av-generating').waitFor({timeout:8000});
  assert.equal(await progressArea.locator('progress').count(),0);
  check('narration shows activity for unknown durations and measured progress with a live ETA only while available');
  library.update(library.flow(session,ttsId),{status:'completed',assetIds:[narration.id]});
  const narrationInput=card.getByRole('region',{name:'本次输入',exact:true});
  await narrationInput.getByText(longText,{exact:true}).waitFor();
  assert.equal(await narrationInput.locator('details,textarea,button').count(),0);
  await narrationInput.getByText('中文',{exact:true}).waitFor();
  async function checkNarrationExport(container){
    await container.getByRole('button',{name:'将 配音成品.wav 导出至其他工具'}).click();
    const menu=page.locator('.av-export-menu:popover-open');
    await menu.waitFor();
    assert.deepEqual(await menu.locator('button').allTextContents(),['音频转文字']);
  }
  await checkActionLayout(card);
  const deleteNarration=card.getByRole('button',{name:'删除 '+narration.name,exact:true});
  await deleteNarration.click();
  const deleteDialog=page.getByRole('dialog',{name:'删除文件',exact:true});
  await deleteDialog.getByText('删除“'+narration.name+'”？',{exact:true}).waitFor();
  const compactSize=await deleteDialog.boundingBox();
  assert(compactSize.width<=350 && compactSize.height<=145,JSON.stringify(compactSize));
  await checkActionLayout(deleteDialog);
  assert(await deleteDialog.getByRole('button',{name:'取消',exact:true}).evaluate(b=>b===document.activeElement));
  await page.keyboard.press('Escape');
  await until(()=>deleteNarration.evaluate(b=>b===document.activeElement));
  evidence.fileDeleteSize={width:compactSize.width,height:compactSize.height};
  const beforeRepeat = await api('state');
  await card.getByRole('button',{name:'再次生成',exact:true}).click();
  const freshNarration = await nextFlow(trainer.flow.id,'tts');
  const repeatedScript = freshNarration.card.getByLabel('配音文字',{exact:true});
  const repeatedStyle = freshNarration.card.getByLabel('朗读风格（可选）');
  assert.equal(await repeatedScript.inputValue(),longText);
  assert.equal(await repeatedStyle.inputValue(),readingStyle);
  assert.equal(await freshNarration.card.getByLabel('音色',{exact:true}).inputValue(),'');
  assert.equal(freshNarration.flow.status,'draft');
  assert.deepEqual(freshNarration.flow.inputs,[]);
  assert.deepEqual(freshNarration.flow.assetIds,[]);
  assert.equal(await freshNarration.card.getByRole('button',{name:'再次生成',exact:true}).count(),0);
  await until(()=>repeatedScript.evaluate(el=>{
    const b=el.getBoundingClientRect();
    return document.elementFromPoint(b.left+b.width/2,b.top+b.height/2)===el;
  }));
  await repeatedScript.fill('只修改这次的配音稿。');
  await repeatedStyle.fill('这次用轻快的语气。');
  await until(async()=>(await api('state')).flows.find(f=>f.id===freshNarration.flow.id)?.params.instruct==='这次用轻快的语气。');
  const afterRepeat = await api('state');
  assert.equal(afterRepeat.flows.length,beforeRepeat.flows.length+1);
  assert.deepEqual(afterRepeat.assets.map(a=>a.id),beforeRepeat.assets.map(a=>a.id));
  assert.deepEqual(afterRepeat.flows.find(f=>f.id===ttsId),beforeRepeat.flows.find(f=>f.id===ttsId));
  await narrationInput.getByText(longText,{exact:true}).waitFor();
  const player=card.getByRole('group',{name:'试听 '+narration.name});
  const seek=player.getByRole('slider',{name:'播放进度'});
  assert.equal(await seek.inputValue(),'0');
  assert.equal(await seek.getAttribute('aria-valuetext'),'0:00 / 0:12');
  const beforePlay=await seek.boundingBox();
  await player.getByRole('button',{name:'播放',exact:true}).click();
  const fill=()=>seek.evaluate(el=>parseFloat(el.style.getPropertyValue('--av-played')));
  await until(async()=>await fill()>4);
  const firstPosition=await fill();
  await until(async()=>await fill()>firstPosition+4);
  await player.getByRole('button',{name:'暂停',exact:true}).click();
  const stoppedAt=await player.locator('audio').evaluate(audio=>{
    if (!audio.paused) throw Error('Audio did not pause');
    return audio.currentTime;
  });
  await until(async()=>Math.abs(Number(await seek.inputValue())-stoppedAt)<.001);
  const afterPlay=await seek.boundingBox();
  assert(Math.abs(beforePlay.width-afterPlay.width)<1 && Math.abs(beforePlay.x-afterPlay.x)<1);
  const paused=await seek.inputValue();
  await page.waitForTimeout(350);
  assert.equal(await seek.inputValue(),paused);
  await seek.click({position:{x:Math.floor(afterPlay.width*.75),y:12}});
  await until(async()=>Math.abs(await player.locator('audio').evaluate(a=>a.currentTime)-9)<.4);
  await seek.press('ArrowLeft');
  assert(Math.abs(Number(await seek.inputValue())-8)<.4);
  await seek.press('End');
  assert.equal(await seek.getAttribute('aria-valuetext'),'0:12 / 0:12');
  await player.getByRole('button',{name:'播放',exact:true}).click();
  await until(async()=>Number(await seek.inputValue())<2);
  await player.getByRole('button',{name:'暂停',exact:true}).click();
  check('generated WAV has a fixed timeline, elapsed/total time, forward playback fill, pause, seek and replay');
  check('repeat narration copies the selected script and reading style into one editable draft; editing leaves the source and audio intact');
  await checkNarrationExport(card);
  await page.locator('.av-export-menu:popover-open').getByText('音频转文字',{exact:true}).click();
  const transcription=await nextFlow(transcribeId,'transcribe');
  assert.deepEqual(transcription.flow.inputs.map(file=>file.id),[narration.id]);
  await transcription.card.getByText(narration.name,{exact:true}).waitFor();
  assert.equal(await card.getAttribute('data-current-task'),'false');
  check('existing narration WAV offers only transcription and opens an inline form with the WAV selected');
  let manageCard=await openTool('本地配音');
  const manageId=await manageCard.getAttribute('data-av-flow');
  await manageCard.getByRole('button',{name:'音色管理',exact:true}).click();
  const customRow=dialog.locator('.av-voice-list>li').filter({hasText:customVoiceName});
  await customRow.getByRole('button',{name:'追加训练',exact:true}).click();
  const append=await nextFlow(manageId,'tts');
  await until(async()=>await append.card.getByLabel('追加训练到',{exact:true}).inputValue()===customVoiceId);
  manageCard=await openTool('本地配音');
  await manageCard.getByRole('button',{name:'音色管理',exact:true}).click();
  await customRow.getByRole('button',{name:'删除音色 '+customVoiceName,exact:true}).click();
  await page.getByRole('dialog',{name:'删除音色',exact:true}).getByRole('button',{name:'删除音色',exact:true}).click();
  await until(async()=>!existsSync(voiceDirectory));
  await dialog.getByRole('button',{name:'关闭音色管理',exact:true}).click();
  check('append targets the selected custom voice and confirmed deletion removes its isolated fixture directory');
  await dock.getByRole('button',{name:'资产中心',exact:true}).click();
  let panel=page.getByRole('region',{name:'资产中心'});await panel.waitFor();await checkActionLayout(panel);
  assert.equal(await panel.getByText('设置已保存',{exact:true}).count(),0);
  const assetDialog=page.getByRole('dialog',{name:'资产中心',exact:true});
  const assetLayout=()=>assetDialog.evaluate(el=>{
    const box=el.getBoundingClientRect(), tools=el.querySelector('.av-asset-toolbar').getBoundingClientRect();
    const body=el.querySelector('.av-asset-browser');
    return {width:box.width,height:box.height,toolbar:tools.height,
      tableOffset:el.querySelector('.av-table-wrap')?.getBoundingClientRect().top-box.top,
      overflow:body.scrollWidth-body.clientWidth};
  });
  const desktopLayout=await assetLayout();
  assert(desktopLayout.width>=1000 && desktopLayout.width<=1100 && desktopLayout.height<=600,JSON.stringify(desktopLayout));
  assert(desktopLayout.toolbar<=38 && desktopLayout.tableOffset<130,JSON.stringify(desktopLayout));
  assert.equal(desktopLayout.overflow,0);
  await page.setViewportSize({width:390,height:760});
  const narrowLayout=await assetLayout();
  assert(narrowLayout.width<=390 && narrowLayout.height<=760 && narrowLayout.overflow<=1,JSON.stringify(narrowLayout));
  await panel.getByRole('button',{name:'日期与大小',exact:true}).click();
  await panel.getByLabel('结束日期',{exact:true}).waitFor();
  assert.equal((await assetLayout()).height,narrowLayout.height);
  await panel.getByRole('button',{name:'日期与大小',exact:true}).click();
  await page.setViewportSize({width:1440,height:1000});
  evidence.assetLayout={desktop:desktopLayout,narrow:narrowLayout};
  check('asset dialog stays within its desktop size cap; default filters and batch actions share one row');
  await verifyScopedSettings();
  await checkNarrationExport(panel.locator('[data-asset-id="ui-narration"]'));
  await page.keyboard.press('Escape');
  check('asset center applies the same source-aware export options to old narration files');
  assert(await panel.locator('[data-asset-id]').count()>=5);
  await panel.getByLabel('搜索文件',{exact:true}).fill('短片.mp4');assert.equal(await panel.locator('[data-asset-id]').count(),1);
  await panel.getByRole('button',{name:'清除筛选',exact:true}).click();
  await panel.getByLabel('类型',{exact:true}).selectOption('audio');assert.equal(await panel.locator('[data-asset-id]').count(),(await api('state')).assets.filter(a=>a.kind==='audio').length);
  await panel.getByRole('button',{name:'清除筛选',exact:true}).click();
  assert(await panel.locator('[data-asset-id="ui-audio"]').getByText('视频提取音频',{exact:true}).count()>0);
  await panel.locator('[data-asset-id="ui-live"]').getByText('视频转Live',{exact:true}).waitFor();
  await panel.getByText('日期与大小',{exact:true}).click();await panel.getByLabel('开始日期',{exact:true}).fill('2026-11-27');await panel.getByLabel('结束日期',{exact:true}).fill('2026-11-27');
  await panel.getByLabel('最小大小（MB）',{exact:true}).fill('3');assert.equal(await panel.locator('[data-asset-id]').count(),0);
  await panel.getByRole('button',{name:/日期与大小/}).click();
  assert.equal(await panel.getByLabel('最小大小（MB）',{exact:true}).isVisible(),false);
  assert.equal(await panel.locator('[data-asset-id]').count(),0);
  assert.equal((await assetLayout()).height,desktopLayout.height);
  await panel.getByRole('button',{name:'清除筛选',exact:true}).click();check('asset search, type/date/size filters, source labels in the asset dialog');

  let row=panel.locator('[data-asset-id="ui-long"]'),trigger=row.getByRole('button',{name:'将 长片.mp4 导出至其他工具'});
  await trigger.hover();await page.locator('.av-export-menu:popover-open').waitFor();
  assert.equal(await page.locator('.av-export-menu:popover-open').getByRole('button',{name:/视频转Live/}).isDisabled(),true);
  await page.keyboard.press('Escape');
  row=panel.locator('[data-asset-id="ui-audio"]');trigger=row.getByRole('button',{name:'将 声音.wav 导出至其他工具'});
  await trigger.focus();await page.keyboard.press('ArrowDown');await page.locator('.av-export-menu:popover-open').waitFor();
  await until(()=>page.evaluate(()=>document.activeElement?.textContent==='音频转文字'));
  await page.keyboard.press('ArrowDown');assert.equal(await page.evaluate(()=>document.activeElement?.textContent),'本地配音');
  const priorExport=(await api('state')).current_flow_id;await page.keyboard.press('Enter');
  const choiceResult=await nextFlow(priorExport,'tts'),choiceId=choiceResult.flow.id,choice=choiceResult.card;
  await choice.getByRole('button',{name:'新建音色',exact:true}).click();await choice.getByLabel('音色名称',{exact:true}).waitFor();
  assert(await choice.getByText('声音.wav',{exact:true}).count()>0);check('hover export, disabled target explanation, keyboard navigation and real native audio-to-voice handoff');

  await dock.getByRole('button',{name:'资产中心',exact:true}).click();panel=page.getByRole('region',{name:'资产中心'});
  await panel.locator('[data-asset-id="ui-video"]').getByRole('button',{name:'将 短片.mp4 导出至其他工具'}).click();
  await page.locator('.av-export-menu:popover-open').getByRole('button',{name:'视频提取音频',exact:true}).click();
  const extractionResult=await nextFlow(choiceId,'extract_audio'),extractionId=extractionResult.flow.id,extraction=extractionResult.card;
  await verifyScopedSettings();
  assert(await extraction.getByText('短片.mp4',{exact:true}).count()>0);
  await extraction.getByLabel('音频格式',{exact:true}).selectOption('wav');await extraction.getByRole('button',{name:'提取音频',exact:true}).click();
  await until(async()=>(await api('state')).flows.find(f=>f.id===extractionId)?.status==='completed');
  const extractionInput=extraction.getByRole('region',{name:'本次输入',exact:true});
  await extractionInput.getByText('短片.mp4',{exact:false}).waitFor();
  await extractionInput.getByText('WAV',{exact:true}).waitFor();
  const source=await extractionInput.locator('video').getAttribute('src');
  const sourceResponse=await context.request.get(report.baseURL+source,{headers:{Range:'bytes=0-15'}});
  assert.equal(sourceResponse.status(),206);
  const produced=(await api('state')).assets.find(a=>library.flow(session,extractionId).assetIds.includes(a.id));assert.equal(produced.kind,'audio');
  const priorVoice=(await api('state')).current_flow_id;
  await extraction.getByRole('button',{name:`将 ${produced.name} 导出至其他工具`}).click();await page.locator('.av-export-menu:popover-open').getByRole('button',{name:'本地配音',exact:true}).click();
  const realChoiceResult=await nextFlow(priorVoice,'tts'),realChoiceId=realChoiceResult.flow.id,realChoice=realChoiceResult.card;await realChoice.getByRole('button',{name:'新建音色',exact:true}).click();
  assert(await realChoice.getByText(produced.name,{exact:true}).count()>0);
  check('real short-video asset → native extraction submit → generated WAV → native voice-training handoff');
  const receiptVoice=(await api('state')).voices[0];
  await until(async()=>(await api('state')).flows.find(f=>f.id===realChoiceId)?.params.voice_action==='voice_create');
  await realChoice.getByText('草稿已保存',{exact:true}).waitFor();
  library.update(library.flow(session,realChoiceId),{status:'completed',message:'音色训练完成',result_voice_id:receiptVoice.id});
  await realChoice.getByRole('button',{name:'使用这个音色配音',exact:true}).click();
  assert.equal(await realChoice.getByRole('button',{name:'再次生成',exact:true}).count(),0);
  const receiptForm=await nextFlow(realChoiceId,'tts');
  await until(async()=>{const s=await api('state');const f=s.flows.find(f=>f.id===s.current_flow_id);return f?.tool==='tts'&&f.params.voice_id===receiptVoice.id;});
  await until(async()=>await receiptForm.card.getByLabel('音色',{exact:true}).inputValue()===receiptVoice.id);
  check('training receipt voice ID prefilled in a new native narration form (completion receipt fixture)');
  library.update(library.flow(session,realChoiceId),{result_voice_id:'deleted-test-voice'});
  await realChoice.getByRole('button',{name:'选择音色配音',exact:true}).click();
  const fallback=await nextFlow(receiptForm.flow.id,'tts');
  await fallback.card.getByRole('button',{name:'音色管理',exact:true}).waitFor();
  assert.equal(await page.getByRole('dialog',{name:'音色管理',exact:true}).count(),0);


  await dock.getByRole('button',{name:'资产中心',exact:true}).click();panel=page.getByRole('region',{name:'资产中心'});
  await panel.getByLabel('选择 短片.mp4',{exact:true}).check();await panel.getByLabel('选择 声音.wav',{exact:true}).check();await panel.getByRole('button',{name:'保存所选',exact:true}).click();
  await panel.getByText('已保存 2 个文件',{exact:true}).waitFor();assert.deepEqual(new Set(nativeCalls.at(-1).data.ids),new Set(['ui-video','ui-audio']));
  const longName='旁白'+'LongFilename'.repeat(6);
  await panel.getByRole('button',{name:'重命名 旁白.txt',exact:true}).click();dialog=page.getByRole('dialog',{name:'重命名文件'});await dialog.getByLabel('文件名称',{exact:true}).fill(longName);await dialog.getByRole('button',{name:'保存',exact:true}).click();await panel.getByRole('button',{name:longName+'.txt',exact:true}).waitFor();
  const deleteText=panel.getByRole('button',{name:'删除 '+longName+'.txt',exact:true});
  await deleteText.click();
  await page.setViewportSize({width:320,height:660});
  const message=deleteDialog.getByText('删除“'+longName+'.txt”？',{exact:true});
  assert(await message.evaluate(p=>p.scrollWidth===p.clientWidth && p.clientHeight>parseFloat(getComputedStyle(p).lineHeight)));
  assert(await deleteDialog.evaluate(d=>d.scrollWidth===d.clientWidth && d.getBoundingClientRect().right<=innerWidth));
  await deleteDialog.getByRole('button',{name:'取消',exact:true}).click();
  assert.equal(await panel.locator('[data-asset-id="ui-text"]').count(),1);
  await page.setViewportSize({width:1440,height:1000});
  await deleteText.click();await deleteDialog.getByRole('button',{name:'删除',exact:true}).click();await until(async()=>await panel.locator('[data-asset-id="ui-text"]').count()===0);
  await panel.locator('[data-asset-id="ui-live"]').getByRole('button',{name:'添加至相册',exact:true}).click();await page.getByRole('dialog',{name:'添加至相册'}).getByRole('button',{name:'添加至相册',exact:true}).click();await panel.getByText('所选 Live Photo 已添加至相册',{exact:true}).waitFor();
  check('batch save handler, rename/delete confirmation, and already-imported Photos feedback (native OS actions stubbed)');

  await page.getByRole('dialog',{name:'资产中心',exact:true}).getByRole('button',{name:'关闭资产中心',exact:true}).click();
  card=await openTool('视频下载');const stateId=await card.getAttribute('data-av-flow');
  library.update(library.flow(session,stateId),{status:'failed',message:'测试站点返回了访问限制，请导入登录凭据后重试。'});
  await card.getByRole('alert').filter({hasText:'测试站点'}).waitFor();assert.equal(await card.getByRole('button',{name:'开始下载',exact:true}).count(),0);
  await openSettingsHome();
  library.update(library.flow(session,stateId),{status:'running',message:'正在下载…',progress:{phase:'downloading',downloaded_bytes:1048576,speed_bps:524288,percent:50}});
  await until(async()=>await card.getAttribute('data-status')==='running');
  await hub.getByRole('button',{name:'取消',exact:true}).click();
  await card.getByText('1.0 MB · 512.0 KB/s',{exact:true}).waitFor();assert.equal(await card.locator('progress').count(),0);
  library.update(library.flow(session,stateId),{status:'completed',message:'已完成',assetIds:['ui-video']});
  await card.getByRole('button',{name:'保存至本地',exact:true}).click();await card.getByText('已保存 1 个文件',{exact:true}).waitFor();
  await openSettingsHome();
  const completedSettings=hub;
  await completedSettings.getByLabel('连接方式',{exact:true}).selectOption('auto');
  await completedSettings.getByRole('button',{name:'保存设置',exact:true}).click();
  await until(async()=>(await api('state')).settings.connection==='auto');
  assert.equal((await api('state')).current_flow_id,stateId);
  assert.equal(await card.getAttribute('data-status'),'completed');
  check('settings remain available during and after a download without starting another task');
  check('failed reason remains visible, unknown totals show bytes/speed only, and result-card save text/feedback');

  for (const width of [1440,960,390]) {
    await page.setViewportSize({width,height:1000});
    await checkDockPosition('active');
  }
  await page.setViewportSize({width:1440,height:1000});
  check('toolbar is aligned to both composer edges at wide and narrow widths');
  const stats=async()=>(await context.request.get(report.statsURL)).json();
  assert.equal((await stats()).requests,0);
  const script='欢迎收听今天的节目。';
  await editor.fill('把这段话配成音频：'+script);await editor.press('Enter');
  const spoken=await nextFlow(stateId,'tts');
  assert.equal(await spoken.card.getByLabel('配音文字',{exact:true}).inputValue(),script);
  assert.equal(spoken.flow.status,'draft');
  await page.getByText('已收到。',{exact:true}).first().waitFor();
  await editor.fill('谢谢');await editor.press('Enter');
  await until(async()=>(await stats()).requests>=3 && (await api('state')).current_flow_id===null);
  assert.equal((await stats()).toolCalls,1);
  evidence.localFixtureRequests=(await stats()).requests;
  check('native composer → local model adapter → native tool call → prefilled inline form; ordinary next turn freezes it');
  await page.reload();await group.waitFor();await group.click();await dock.waitFor();
  await page.locator(`[data-av-flow="${ttsId}"]`).getByRole('region',{name:'本次输入'}).getByText(longText,{exact:true}).waitFor();
  check('reopened conversation retains submitted text and its outputs');
  card=await openTool('本地配音');
  const generationId=await card.getAttribute('data-av-flow');
  await card.getByLabel('朗读风格（可选）').waitFor();
  assert.equal(await card.getByLabel('语言',{exact:true}).locator('option').count(),11);
  await card.locator('.av-form-footer').getByRole('button',{name:'设置',exact:true}).click();
  const narrationSettings=page.getByRole('dialog',{name:'本地配音设置'});
  assert.equal(await narrationSettings.getByLabel('连接方式',{exact:true}).count(),0);
  const speed=narrationSettings.getByLabel('语速倍率',{exact:true});
  await speed.waitFor();
  assert.equal(await speed.inputValue(),'1.1');
  await narrationSettings.getByText('预置音色 · Qwen3-TTS 1.7B CustomVoice · 4-bit').waitFor();
  await narrationSettings.getByText('自建音色 · Qwen3-TTS 1.7B Base · 4-bit').waitFor();
  const advanced=narrationSettings.locator('summary').getByText('高级设置',{exact:true});
  assert.equal(await narrationSettings.getByRole('spinbutton').count(),1);
  await advanced.click();
  assert.equal(await narrationSettings.getByRole('spinbutton').count(),8);
  await speed.fill('1.25');
  await narrationSettings.getByLabel('语调变化（Temperature）').fill('0.75');
  await advanced.click();
  assert.equal(await narrationSettings.getByRole('spinbutton').count(),1);
  await advanced.click();
  assert.equal(await narrationSettings.getByLabel('语调变化（Temperature）').inputValue(),'0.75');
  await narrationSettings.getByRole('button',{name:'保存设置'}).click();
  await narrationSettings.waitFor({state:'hidden'});
  await openSettingsHome();
  assert.equal(await globalSpeed.inputValue(),'1.25');
  assert.equal(await hub.getByRole('spinbutton').count(),1);
  await hub.getByRole('button',{name:'恢复配音默认值'}).click();
  assert.equal(await globalSpeed.inputValue(),'1');
  await hub.getByRole('button',{name:'取消',exact:true}).click();
  await card.getByLabel('配音文字',{exact:true}).fill('你好，今天是周末。');
  await card.getByLabel('朗读风格（可选）').fill('自然、清晰地朗读。');
  await card.getByRole('button',{name:'生成配音',exact:true}).click();
  await card.locator('.av-generating').waitFor();
  assert.equal(await card.locator('progress').count(),0);
  await card.getByRole('button',{name:'再次生成',exact:true}).waitFor({timeout:120000});
  const generation=library.flow(session,generationId);
  assert.equal(generation.status,'completed',generation.message);
  assert.equal(generation.params.tts_options.speed,1.25);
  assert.equal(generation.params.tts_options.temperature,0.75);
  assert.equal(generation.input_display.model,'Qwen3-TTS 1.7B CustomVoice · 4-bit');
  const generated=library.asset(generation.assetIds[0]);
  assert(generated.has_audio && generated.duration>0 && generated.size>44);
  const generatedSeek=card.getByRole('slider',{name:'播放进度'});
  assert.equal(Number(await generatedSeek.getAttribute('max')),generated.duration);
  assert.equal(await generatedSeek.inputValue(),'0');
  await card.getByRole('button',{name:generated.name,exact:true}).click();
  const previewSeek=page.getByRole('dialog').getByRole('slider',{name:'播放进度'});
  assert.equal(Number(await previewSeek.getAttribute('max')),generated.duration);
  await page.getByRole('dialog').getByRole('button',{name:'关闭',exact:true}).last().click();
  await card.getByRole('region',{name:'本次输入'}).getByText('1.25×').waitFor();
  await openSettingsHome();
  await hub.getByRole('button',{name:'恢复配音默认值'}).click();
  await hub.getByRole('button',{name:'保存设置'}).click();
  await hub.waitFor({state:'hidden'});
  await card.getByRole('region',{name:'本次输入'}).getByText('1.25×').waitFor();
  check('1.7B settings save/reset, actual CustomVoice WAV, and immutable applied settings');
  await card.getByRole('button',{name:'再次生成',exact:true}).click();
  const repeatGeneration=await nextFlow(generationId,'tts');
  assert.equal(await repeatGeneration.card.getByLabel('配音文字',{exact:true}).inputValue(),generation.params.text);
  assert.equal(await repeatGeneration.card.getByLabel('朗读风格（可选）').inputValue(),generation.params.instruct);
  assert.equal(repeatGeneration.flow.status,'draft');
  check('repeat on a real generated WAV opens with the submitted text and reading style');
  const workspaceRow=page.locator('[role="treeitem"][data-row-key^="workspace:"]').filter({hasText:'音视频工具箱'}).first();
  await workspaceRow.hover();
  await workspaceRow.getByRole('button',{name:/新建会话/}).click();
  await until(async()=>await page.locator('article[data-av-flow]').count()===0);
  for (const width of [1440,960,390]) {
    await page.setViewportSize({width,height:900});
    await checkDockPosition('empty');
  }
  const flowCountBeforeSettings=library.list('flow').length;
  await openSettingsHome();
  assert.equal(await globalMode.inputValue(),'auto');
  assert.equal(await globalSpeed.inputValue(),'1');
  await globalSpeed.scrollIntoViewIfNeeded();
  const footer=hub.locator('footer').getByRole('button',{name:'保存设置'});
  assert(await footer.evaluate(button=>{
    const rect=button.getBoundingClientRect();
    return rect.bottom<=innerHeight && rect.right<=innerWidth &&
      button.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
  }));
  await footer.click();
  await hub.waitFor({state:'hidden'});
  assert.equal(library.list('flow').length,flowCountBeforeSettings);
  assert.equal(await page.locator('article[data-av-flow]').count(),0);
  check('fresh empty conversation on a narrow screen exposes both settings and saves without creating a task');
  await page.setViewportSize({width:1440,height:1000});
  check('empty and active conversations keep one upper row; native workspace and mode menus open below the empty composer');
  await dock.getByRole('button',{name:'资产中心',exact:true}).click();
  await page.getByRole('dialog',{name:'资产中心',exact:true}).getByText('短片.mp4',{exact:true}).waitFor();
  await page.getByRole('dialog',{name:'资产中心',exact:true}).getByRole('button',{name:'关闭资产中心',exact:true}).click();
  assert.equal(await page.locator('article[data-av-flow]').count(),0);
  check('a new empty conversation exposes the same toolbar and workspace assets without importing history');
  const otherAssets=library.list('asset').filter(a=>a.id!==audio.id);
  library.tx(()=>otherAssets.forEach(a=>library.del('asset',a.id)));
  const showAssets=dock.getByRole('button',{name:'资产中心',exact:true});
  const closeAssets=assetDialog.getByRole('button',{name:'关闭资产中心',exact:true});
  try {
    await showAssets.click();
    await assetDialog.getByText('1 个文件',{exact:true}).waitFor();
    const one=await assetLayout();
    assert(one.height<300 && one.width<=1100,JSON.stringify(one));
    const tailSpace=await assetDialog.evaluate(el=>el.getBoundingClientRect().bottom-
      el.querySelector('.av-table tbody tr:last-child').getBoundingClientRect().bottom);
    assert(tailSpace>=0 && tailSpace<45,'empty space below a single file: '+tailSpace);
    const bounds=await closeAssets.boundingBox();
    assert(bounds.width>=100 && bounds.height>=48);
    assert(await closeAssets.evaluate(b=>{
      const r=b.getBoundingClientRect(), x=r.left+r.width/2,y=r.top+r.height/2;
      return [[r.left+2,y],[r.right-2,y],[x,r.top+2],[x,r.bottom-2]].every(([x,y])=>b.contains(document.elementFromPoint(x,y)));
    }));
    await closeAssets.click({position:{x:2,y:bounds.height/2}});
    await assetDialog.waitFor({state:'hidden'});
    await until(()=>showAssets.evaluate(el=>document.activeElement===el));
    evidence.assetLayout.singleFile={width:one.width,height:one.height,tailSpace,close:[bounds.width,bounds.height]};
  } finally {
    library.tx(()=>otherAssets.forEach(a=>library.put('asset',a)));
  }
  for(let i=0;i<18;i++)fixture('extra-'+i,'资产样本'+i+'.wav','audio','tts');
  await showAssets.click();
  await assetDialog.locator('[data-asset-id="ui-extra-17"]').waitFor();
  const body=assetDialog.locator('.av-asset-browser');
  const top=await closeAssets.boundingBox();
  assert(await body.evaluate(b=>{b.scrollTop=b.scrollHeight;return b.scrollTop>0;}));
  assert.equal((await closeAssets.boundingBox()).y,top.y);
  const last=assetDialog.locator('tbody tr').last();
  assert(await last.evaluate(el=>el.getBoundingClientRect().bottom<=el.closest('dialog').getBoundingClientRect().bottom));
  await closeAssets.click({position:{x:top.width-2,y:top.height/2}});
  await assetDialog.waitFor({state:'hidden'});
  check('single asset fits closely; long lists scroll independently; both edges of the large close button dismiss the dialog');
  assert.deepEqual([...new Set(firstFrames.map(frame=>frame.title))].sort(),
    ['工具箱设置','本地配音设置','视频下载设置'].sort());
  for (const frame of firstFrames) {
    assert.equal(frame.loading,false);
    assert.equal(frame.download,frame.title!=='本地配音设置');
    assert.equal(frame.tts,frame.title!=='视频下载设置');
  }
  check('all three settings dialogs show real controls on first open; a cancelled cold read never opens a dialog');
  assert.deepEqual(errors,[]);evidence.passed=true;check('no uncaught browser errors');
}catch(error){evidence.passed=false;evidence.error=error.message;evidence.body=(await page.locator('body').innerText()).slice(-18000);console.error(evidence.error);process.exitCode=1;}
finally{
  evidence.browserErrors=errors;evidence.nativeCalls=nativeCalls;
  writeFileSync(join(report.root,'ui-report.json'),JSON.stringify(evidence,null,2));
  await page.unrouteAll({behavior:'ignoreErrors'});await browser.close();library.close();
  console.log(JSON.stringify({passed:evidence.passed,checks:evidence.checks.length,report:join(report.root,'ui-report.json')}));
}
