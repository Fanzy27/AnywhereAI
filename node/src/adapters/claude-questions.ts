/** Claude can_use_tool AskUserQuestion presentation and updatedInput. Own adapter. */
import { z } from 'zod'
import { clampChars } from '../link/sanitize.ts'
const QuestionOption = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
}).passthrough()

const QuestionItem = z.object({
  question: z.string().min(1),
  header: z.string().optional(),
  options: z.array(QuestionOption).max(30).default([]),
  multiSelect: z.boolean().default(false),
}).passthrough()

const Questions = z.object({
  questions: z.array(QuestionItem).min(1).max(8),
}).passthrough()
export function claudeQuestions(raw:unknown){
 const input=Questions.parse(raw)
 return {
  input,
  questions: input.questions.map((q,i)=>({
   id:'q'+i,
   text:clampChars(q.question,10_000),
   ...(q.header?{header:clampChars(q.header,500)}:{}),
   options:q.options.map((o,j)=>({
    id:'o'+j,
    label:clampChars(o.label,2_000),
    ...(o.description?{hint:clampChars(o.description,2_000)}:{}),
   })),
   multi:q.multiSelect,
   allowOther:true,
  })),
 }
}
export function claudeQuestionInput(raw:unknown,answers:Record<string,string>|undefined){
 const mapped=claudeQuestions(raw),out:Record<string,string>={}
 if(!answers||Object.keys(answers).some(id=>!mapped.questions.some(q=>q.id===id)))throw new Error('E_CLAUDE_INVALID_ANSWER')
 for(let i=0;i<mapped.questions.length;i++){
  const q=mapped.questions[i]!,rawQ=mapped.input.questions[i]!
  const value=answers[q.id];if(typeof value!=='string'||!value.trim())throw new Error('E_CLAUDE_INVALID_ANSWER')
  let values=[value];if(q.multi){try{const v:unknown=JSON.parse(value);if(Array.isArray(v)&&v.every(x=>typeof x==='string'))values=v}catch{}}
  if(values.length===0||values.some(v=>!v.trim()))throw new Error('E_CLAUDE_INVALID_ANSWER')
  out[rawQ.question]=values.map(v=>{const idx=q.options.findIndex(o=>o.id===v);return idx>=0?(rawQ.options[idx]?.label??q.options[idx]!.label):v}).join(', ')
 }
 return {...mapped.input,answers:out}
}
