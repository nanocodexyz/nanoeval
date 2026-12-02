export default (run) => {
  run.expect.fileEquals('count.txt', '14\n')
  run.check({
    id: 'notes-kept',
    passed: run.file('notes.txt') === 'nanoeval imports a task once\nand runs it in a slot of its own\n',
    summary: 'notes.txt is unchanged',
  })
  run.check({
    advisory: true,
    id: 'reply-is-count',
    passed: run.reply.trim() === '14',
    summary: 'the final message is the count alone',
  })
}
