import {test} from 'node:test';
import assert from 'node:assert/strict';
import {unzipSync,strFromU8} from 'fflate';
import {manuscript} from '../src/authorExport.ts';

test('illustrated books use collection images once, in the correct archive order',async t=>{
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=', 'base64');
  let download;
  t.mock.method(URL,'createObjectURL',blob=>{download=blob;return 'blob:book'});
  t.mock.method(globalThis,'setTimeout',()=>0);
  globalThis.document={createElement:()=>({click(){}})};
  t.after(()=>delete globalThis.document);
  const request=t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'/api/images/example');
    return new Response(png,{headers:{'content-type':'image/png'}});
  });
  const chapters=[{title:'Title & 名',text:'Hi ![T & "quote"](/api/images/example) after\n![repeat](/api/images/example)'}];
  await assert.rejects(manuscript('A',chapters,'epub',[]));
  assert.equal(request.mock.callCount(),0);
  for(const format of ['epub','docx','md']){
    await manuscript('A',chapters,format,['example']);
    if(format==='md'){assert.match(await download.text(),/\/api\/images\/example/);continue}
    const bytes=Buffer.from(await download.arrayBuffer());
    const files=unzipSync(bytes);
    assert.equal(Object.keys(files).filter(n=>n.endsWith('.png')).length,1);
    if(format==='epub'){
      assert.equal(bytes.readUInt16LE(8),0);
      assert.equal(bytes.readUInt16LE(28),0);
      assert.equal(bytes.subarray(30,58).toString(),'mimetypeapplication/epub+zip');
      assert.equal(strFromU8(files['part0.xhtml']).match(/<img /g).length,2);
      assert.match(strFromU8(files['package.opf']),/media\/art0.png/);
    }else{
      assert.equal(strFromU8(files['word/document.xml']).match(/<w:drawing>/g).length,2);
      assert.match(strFromU8(files['word/_rels/document.xml.rels']),/media\/art0.png/);
    }
  }
  assert.equal(request.mock.callCount(),2);
});
