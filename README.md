# UofT Explorer

![Python](https://img.shields.io/badge/python-3670A0?style=for-the-badge&logo=python&logoColor=ffdd54)
![Flask](https://img.shields.io/badge/flask-%23000.svg?style=for-the-badge&logo=flask&logoColor=white)
![React](https://img.shields.io/badge/react-%2320232a.svg?style=for-the-badge&logo=react&logoColor=%2361DAFB)
![TypeScript](https://img.shields.io/badge/typescript-%23007ACC.svg?style=for-the-badge&logo=typescript&logoColor=white)
![TailwindCSS](https://img.shields.io/badge/tailwindcss-%2338B2AC.svg?style=for-the-badge&logo=tailwind-css&logoColor=white)
![Jupyter Notebook](https://img.shields.io/badge/jupyter-%23FA0F00.svg?style=for-the-badge&logo=jupyter&logoColor=white)

A graph visualizer tool for courses, programs, departments, and their requisites at the University of Toronto.

## [Website](https://uoftexplorer.ca)

<div align="center">
  <img src="docs/images/homepage.png" width="355" />
  <img src="docs/images/3d-graph.png" width="355" />
  <img src="docs/images/pathexplorer.png" width="355" />
</div>

## Features

- **Graph Querying**: Generate graph visualizations of courses by searching for courses and programs, and filtering by CR/NCR, breadth requirements, and department.
- **2D and 3D Graph Visualizations**: Explore colour-coded graph visualizations of courses and their relationships in 2D and 3D.
- **Path Explorer Tool — Find Eligible Courses**: Discover what courses you become eligible to take based on the courses you have already completed.
- **Path Explorer Tool — Course Planning Recommendations**: Find the optimal course combination to take in order to become eligible for a desired course.
- **Scheduler**: Build conflict-free schedules from course section times and combine schedule filters and rankings, including browser-side effects that update without another request. A standalone Flask GUI and CLI are also available; see [`schedule_builder/README.md`](schedule_builder/README.md).
- **Live Graph Statistics**: View statistics about the graphs you generate.
- **Global Statistics**: A report on computed statistics across the Faculty of Arts & Science at UofT.

## Related Projects

- [Courseography](https://courseography.cdf.toronto.edu/graph)
- [UofT Index](https://uoftindex.ca/home)
- [Enrollment Tracker](https://icprplshelp.github.io/UofT-Enrollment-Tracker/)

## Project Structure

![Project Structure](docs/diagrams/project_structure.svg)

## Contributors

<a href="https://github.com/andrei-akopian/UofTExplorer/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=andrei-akopian/UofTExplorer" />
</a>

## Documentation

See the [UofT Explorer Documentation Homepage](docs/README.md).
