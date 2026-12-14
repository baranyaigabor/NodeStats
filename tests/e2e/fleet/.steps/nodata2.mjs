export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/desktop')
    await page.getByText('When data is missing').click()
    const cpu = page.getByRole('combobox', { name: 'CPU', exact: true })
    console.log('count', await cpu.count())
    await cpu.click()
    console.log(await page.getByRole('listbox').ariaSnapshot())
    await page.keyboard.press('Escape')
    const offline = page.getByRole('combobox', { name: 'Offline', exact: true })
    await offline.click()
    console.log(await page.getByRole('listbox').ariaSnapshot())
}
