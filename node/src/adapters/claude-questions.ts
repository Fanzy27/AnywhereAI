/** Claude can_use_tool AskUserQuestion presentation and updatedInput. Own adapter. */
import { z } from 'zod'
const Questions = z.object({ questions: z.array(z.object({ question:z.string().min(1),header:z.string().optional(),options:z.array(z.object({label:z.string().min(1),description:z.string().optional()})).max(30).default([]),multiSelect:z.boolean().default(false) })).min(1).max(8) }).passthrough()
export function claudeQuestions(raw:unknown){
 const input=Questions.parse(raw)
 return { input, questions: input.questions.map((q,i)=>({id:'q'+i,text:q.question,...(q.header?{header:q.header}:{}),options:q.options.map((o,j)=>({id:'o'+j,label:o.label,...(o.description?{hint:o.description}:{})})),multi:q.multiSelect,allowOther:true})) }
}
export function claudeQuestionInput(raw:unknown,answers:Record<string,string>|undefined){
 const mapped=claudeQuestions(raw),out:Record<string,string>={}
 if(!answers||Object.keys(answers).some(id=>!mapped.questions.some(q=>q.id===id)))throw new Error('E_CLAUDE_INVALID_ANSWER')
 for(const q of mapped.questions){
  const value=answers[q.id];if(typeof value!=='string'||!value.trim())throw new Error('E_CLAUDE_INVALID_ANSWER')
  let values=[value];if(q.multi){try{const v:unknown=JSON.parse(value);if(Array.isArray(v)&&v.every(x=>typeof x==='string'))values=v}catch{}}
  if(values.length===0||values.some(v=>!v.trim()))throw new Error('E_CLAUDE_INVALID_ANSWER')
  out[q.text]=values.map(v=>q.options.find(o=>o.id===v)?.label??v).join(', ')
 }
 return {...mapped.input,answers:out}
}
